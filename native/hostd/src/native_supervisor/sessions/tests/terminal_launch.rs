//! Terminal launches against a fake CLI that records what it was started with.

use std::time::Duration;

use super::*;

mod rejected_resume;

pub(super) struct FakeCli {
    pub(super) path: std::path::PathBuf,
    _dir: TempDir,
}

impl FakeCli {
    /// Appends one line of arguments per launch, then runs the extra script.
    pub(super) fn new(cmd: &str, sh: &str) -> Self {
        let dir = TempDir::new().expect("fake CLI dir");
        #[cfg(windows)]
        let (name, body, _) = (
            "cli.cmd",
            format!("@echo off\r\necho %* >> \"%~f0.args\"\r\n{cmd}\r\n"),
            sh,
        );
        #[cfg(unix)]
        let (name, body, _) = (
            "cli.sh",
            format!("#!/bin/sh\necho \"$*\" >> \"$0.args\"\n{sh}\n"),
            cmd,
        );
        let path = dir.path().join(name);
        #[cfg(windows)]
        std::fs::write(&path, body).expect("fake CLI");
        #[cfg(unix)]
        crate::test_script::write_executable(&path, &body);
        Self { path, _dir: dir }
    }

    pub(super) fn args(&self) -> String {
        let mut file = self.path.clone().into_os_string();
        file.push(".args");
        std::fs::read_to_string(file).expect("recorded arguments")
    }

    fn started(&self) -> bool {
        let mut file = self.path.clone().into_os_string();
        file.push(".args");
        std::path::Path::new(&file).exists()
    }
}

/// A supervisor whose `provider` resolves to a fake CLI.
pub(super) fn fake_provider(provider: &str) -> (Harness, FakeCli) {
    scripted_provider(provider, "", "")
}

fn scripted_provider(provider: &str, cmd: &str, sh: &str) -> (Harness, FakeCli) {
    let cli = FakeCli::new(cmd, sh);
    let manifest = AcpProviderManifest {
        binary: cli.path.to_string_lossy().into_owned(),
        ..fake_manifest(provider)
    };
    (Harness::new(vec![manifest]), cli)
}

pub(super) fn start_payload(thread_id: &str, provider: &str, config: Value) -> Value {
    let cwd = std::env::temp_dir();
    let kind = if cfg!(windows) { "windows" } else { "posix" };
    json!({
        "threadId": thread_id,
        "projectLocation": { "kind": kind, "path": cwd },
        "agentKind": provider,
        "presentationMode": "terminal",
        "config": config,
        "prompt": "",
    })
}

impl Harness {
    /// Start a terminal thread and wait until its CLI exits.
    pub(super) fn run_terminal(&self, payload: &Value) {
        self.start_terminal(payload);
        self.wait_for_cli_exit(payload);
    }

    fn start_terminal(&self, payload: &Value) {
        self.service
            .dispatch("startThread", payload)
            .expect("start terminal thread");
    }

    fn wait_for_cli_exit(&self, payload: &Value) {
        let thread_id = payload["threadId"].clone();
        self.wait_for_event(Duration::from_secs(20), |event| {
            event["type"] == "thread-exited" && event["threadId"] == thread_id
        })
        .expect("CLI exit");
    }
}

#[test]
fn saved_config_reaches_the_cli_ahead_of_user_arguments() {
    let (h, cli) = fake_provider("gemini");
    let mut payload = start_payload(
        "config-launch",
        "gemini",
        json!({"model":"model-x","approvalPolicy":"yolo"}),
    );
    payload["argsOverride"] = json!(["--user-flag"]);
    h.run_terminal(&payload);
    let args = cli.args();
    let at = |needle: &str| {
        args.find(needle)
            .unwrap_or_else(|| panic!("{needle}: {args}"))
    };
    assert!(at("--model") < at("--approval-mode=yolo"));
    assert!(at("--approval-mode=yolo") < at("--user-flag"));
}

fn stored_session_id(h: &Harness, thread_id: &str) -> Option<String> {
    let thread =
        h.db.execute_op("read_thread", &json!({ "id": thread_id }))
            .expect("thread row");
    thread["sessionRef"]["providerSessionId"]
        .as_str()
        .map(str::to_owned)
}

pub(super) fn create_thread(h: &Harness, thread_id: &str, provider: &str) {
    let at = "2026-01-01T00:00:00.000Z";
    let location = json!({"kind":"posix","path":"/tmp"});
    let project = json!({"id":"p", "name":"Project", "location":location, "createdAt":at});
    h.db.upsert_project(&project, 0, &h.events)
        .expect("project");
    let thread = json!({"id":thread_id, "projectId":"p", "title":"Thread", "agentKind":provider,
        "config":{}, "status":"idle", "attention":"none", "createdAt":at, "updatedAt":at});
    h.db.upsert_thread(&thread, 0, &h.events).expect("thread");
}

#[test]
fn a_new_thread_keeps_its_session_id_and_resumes_it() {
    let (h, cli) = fake_provider("gemini");
    create_thread(&h, "resumed", "gemini");
    let mut payload = start_payload("resumed", "gemini", json!({}));
    h.run_terminal(&payload);
    let id = stored_session_id(&h, "resumed").expect("saved id");
    let args = cli.args();
    assert!(args.contains(&format!("--session-id {id}")), "{args}");

    payload["sessionRef"] = json!({ "providerSessionId": id });
    h.run_terminal(&payload);
    let args = cli.args();
    assert!(args.contains(&format!("--resume {id}")), "{args}");
    assert_eq!(stored_session_id(&h, "resumed"), Some(id));
}

#[test]
fn a_rejected_resume_starts_a_new_conversation() {
    let error = "Error resuming session: Invalid session identifier";
    let (h, cli) = scripted_provider(
        "gemini",
        &format!("echo %* | findstr /c:\"--resume\" >nul && echo {error}"),
        &format!("case \"$*\" in *--resume*) echo '{error}' ;; esac"),
    );
    create_thread(&h, "stale", "gemini");
    let mut payload = start_payload("stale", "gemini", json!({}));
    payload["sessionRef"] = json!({ "providerSessionId": "gone" });
    h.run_terminal(&payload);
    let args = cli.args();
    let launches: Vec<&str> = args.lines().collect();
    assert_eq!(launches.len(), 2, "{args}");
    assert!(launches[0].contains("--resume gone"), "{args}");
    let id = stored_session_id(&h, "stale").expect("replacement id");
    assert!(
        launches[1].contains(&format!("--session-id {id}")),
        "{args}"
    );
}

#[test]
fn an_unsafe_saved_session_id_is_refused() {
    let (h, _cli) = fake_provider("gemini");
    let mut payload = start_payload("unsafe", "gemini", json!({}));
    payload["sessionRef"] = json!({ "providerSessionId": "--yolo" });
    let error = h
        .service
        .dispatch("startThread", &payload)
        .expect_err("refused");
    assert!(error.to_string().contains("session id"), "{error}");
}

/// A CLI that stores a kimi-style session, with `after` run once it has.
fn storing_provider(after_cmd: &str, after_sh: &str) -> (Harness, FakeCli, TempDir, Value) {
    let (h, cli) = scripted_provider(
        "kimi",
        &format!("mkdir \"%KIMI_CODE_HOME%\\sessions\\k\\stored-1\"\r\n{after_cmd}"),
        &format!("mkdir -p \"$KIMI_CODE_HOME/sessions/k/stored-1\"\n{after_sh}"),
    );
    create_thread(&h, "stored", "kimi");
    let home = TempDir::new().expect("session store");
    let mut payload = start_payload("stored", "kimi", json!({}));
    payload["env"] = json!({ "KIMI_CODE_HOME": home.path() });
    (h, cli, home, payload)
}

/// Start the thread and wait for the id its CLI stored.
fn learns_the_stored_id(h: &Harness, payload: &Value) {
    h.service
        .dispatch("startThread", payload)
        .expect("start terminal thread");
    h.wait_for_event(Duration::from_secs(20), |event| {
        event["type"] == "thread-state" && event["sessionRef"]["providerSessionId"] == "stored-1"
    })
    .expect("session id");
    assert_eq!(stored_session_id(h, "stored").as_deref(), Some("stored-1"));
}

#[test]
fn a_session_the_cli_names_is_learned_while_it_runs() {
    let (h, _cli, _home, payload) =
        storing_provider("echo ready\r\nset /p wait=", "echo ready\nread wait");
    learns_the_stored_id(&h, &payload);
}

#[test]
fn a_session_stored_just_before_exit_is_still_learned() {
    let (h, _cli, _home, payload) = storing_provider("", "");
    learns_the_stored_id(&h, &payload);
}

#[test]
fn saved_mcp_servers_reach_a_terminal_cli() {
    let (h, cli) = fake_provider("qoder");
    create_thread(&h, "with-mcp", "qoder");
    let server = json!({"id":"docs", "name":"docs", "enabled":true,
        "transport":{"type":"stdio", "command":"docs-server", "args":[]}});
    h.db.update_shared_settings(&json!({ "mcpServers": [server] }), None, &h.events)
        .expect("settings");
    h.run_terminal(&start_payload("with-mcp", "qoder", json!({})));
    let args = cli.args();
    assert!(args.contains("--mcp-config"), "{args}");
}

#[test]
fn a_terminal_thread_names_the_mcp_servers_whose_secrets_could_not_be_opened() {
    let (h, _cli) = fake_provider("qoder");
    create_thread(&h, "locked", "qoder");
    let server = json!({"id":"broken", "name":"broken", "enabled":true,
        "transport":{"type":"http", "url":"https://example.test/mcp",
            "headers":{"X-Key":"lc-safe:v1:AAAA:AAAA:AAAA"}}});
    h.db.update_shared_settings(&json!({ "mcpServers": [server] }), None, &h.events)
        .expect("settings");
    h.drain_events();
    h.start_terminal(&start_payload("locked", "qoder", json!({})));
    h.service.flush_runtime_events("locked");
    assert_eq!(
        warning_messages(&h.drain_events()),
        [json!(
            "A saved secret could not be opened, so this terminal session runs without these MCP servers: broken. Enter the secret again in Settings."
        )]
    );
}

#[test]
fn terminal_agents_disable_background_updates() {
    for (provider, key, expected) in [
        ("antigravity", "AGY_CLI_DISABLE_AUTO_UPDATE", "true"),
        ("commandcode", "COMMANDCODE_SKIP_UPDATES", "1"),
    ] {
        let cli = FakeCli::new(
            &format!("echo [%{key}%] > \"%~f0.env\""),
            &format!("echo \"[${key}]\" > \"$0.env\""),
        );
        let h = Harness::new(vec![fake_manifest("commandcode")]);
        let mut payload = start_payload("terminal-update", provider, json!({}));
        payload["commandOverride"] = json!(cli.path);
        h.run_terminal(&payload);
        let mut recorded = cli.path.clone().into_os_string();
        recorded.push(".env");
        let recorded = std::fs::read_to_string(recorded).expect("recorded environment");
        assert_eq!(recorded.trim(), format!("[{expected}]"), "{provider}");
    }
}

#[test]
fn a_terminal_cli_behind_a_proxy_still_reaches_loopback() {
    let (h, cli) = scripted_provider(
        "gemini",
        "echo [%NO_PROXY%] > \"%~f0.env\"",
        "echo \"[$NO_PROXY]\" > \"$0.env\"",
    );
    let mut payload = start_payload("proxied", "gemini", json!({}));
    payload["env"] = json!({"HTTP_PROXY":"http://proxy.invalid:9", "NO_PROXY":"internal.test"});
    h.run_terminal(&payload);
    let mut recorded = cli.path.clone().into_os_string();
    recorded.push(".env");
    let recorded = std::fs::read_to_string(recorded).expect("recorded environment");
    for host in ["internal.test", "127.0.0.1", "localhost", "::1"] {
        assert!(recorded.contains(host), "{host}: {recorded}");
    }
}

#[test]
fn removing_a_registry_install_stops_its_live_sessions() {
    // It runs until its input closes, and starts nothing that could outlive it.
    let cli = FakeCli::new("set /p line=", "read line");
    let dir = TempDir::new().expect("host dir");
    let db = Arc::new(EmbeddedDb::open(&dir.path().join("state.sqlite")).expect("db"));
    let events = Arc::new(EventBus::new());
    let host = crate::native_supervisor::NativeSupervisor::new_direct(
        dir.path().to_path_buf(),
        Arc::clone(&db),
        Arc::clone(&events),
        Arc::new(TerminalScrollbackPersistence::with_defaults(Arc::clone(
            &db,
        ))),
        Arc::new(SupervisorSessionRegistry::new()),
    );
    db.update_shared_settings(
        &json!({"acpRegistryInstalledAgents":
            {"demo":{"id":"demo", "adapterKind":"acp-generic:demo"}}}),
        None,
        &events,
    )
    .expect("settings");
    let dispatch = |method: &str, payload: &Value| {
        host.dispatch(method, payload)
            .unwrap_or_else(|| panic!("{method} is unhandled"))
            .unwrap_or_else(|error| panic!("{method}: {error}"))
    };
    for (thread, agent) in [
        ("removed", "acp-generic:demo"),
        ("kept", "acp-generic:other"),
    ] {
        let mut payload = start_payload(thread, agent, json!({}));
        payload["commandOverride"] = json!(cli.path);
        dispatch("startThread", &payload);
    }
    dispatch("removeAcpRegistryAgent", &json!({ "agentId": "demo" }));
    assert!(host.sessions().get("removed").is_none());
    assert!(host.sessions().get("kept").is_some());
    dispatch("closeThread", &json!({ "threadId": "kept" }));
}

#[test]
fn status_reports_move_a_running_terminal_thread() {
    // It ignores what is typed, and lives longer than the test needs.
    let (h, _cli) = scripted_provider("gemini", "ping -n 10 127.0.0.1 >nul", "sleep 9");
    create_thread(&h, "live", "gemini");
    h.service
        .dispatch("startThread", &start_payload("live", "gemini", json!({})))
        .expect("start terminal thread");
    let generation = lock_unpoisoned(&h.service.inner.state).sessions["live"].generation;
    let status = || h.registry.get("live").expect("registered").status();
    let callbacks = h.service.build_terminal_callbacks(
        "live".to_owned(),
        generation,
        "instance".to_owned(),
        Vec::new(),
        Some(
            &super::super::super::providers::terminal_provider("gemini")
                .expect("gemini")
                .status,
        ),
    );
    let on_status = callbacks.on_status.expect("status");
    on_status(&json!({"status":"needs_approval", "attention":"needs_approval"}));
    assert_eq!(status(), ThreadStatus::NeedsApproval);
    let on_osc = callbacks.on_osc.expect("osc");
    on_osc(&json!({"events":[{"kind":"title", "code":0, "text":"◇  Ready"}]}));
    assert_eq!(status(), ThreadStatus::Idle);

    // Once the CLI reports through its hooks, its screen no longer decides.
    h.service
        .accept_hook_event(
            json!({"protocolVersion":1, "agentKind":"gemini", "pluginVersion":"1.0.0",
                "ts":1, "threadId":"live", "intent":"session.turn_started", "extra":{}})
            .to_string()
            .as_bytes(),
        )
        .expect("hook event");
    on_status(&json!({"status":"idle", "attention":"none"}));
    assert_eq!(status(), ThreadStatus::Working);

    // No hook runs when the user interrupts a reply.
    let type_key = |data: &str| {
        h.service
            .write_terminal(&json!({"threadId":"live", "data":data}))
            .expect("type");
    };
    type_key("\u{1b}[A");
    std::thread::sleep(Duration::from_millis(1_500));
    assert_eq!(status(), ThreadStatus::Working);
    let _ = h.drain_events();
    type_key("\u{1b}");
    h.wait_for_event(Duration::from_secs(10), |event| {
        event["type"] == "thread-state" && event["status"] == "idle"
    })
    .expect("idle after Esc");
    h.service
        .dispatch("closeThread", &json!({"threadId":"live"}))
        .expect("stop");
}

#[test]
fn an_interrupt_the_cli_ignores_leaves_it_working() {
    let (h, _cli) = scripted_provider("gemini", "set /p WAIT=", "read WAIT");
    create_thread(&h, "live", "gemini");
    h.service
        .dispatch("startThread", &start_payload("live", "gemini", json!({})))
        .expect("start terminal thread");
    let generation = lock_unpoisoned(&h.service.inner.state).sessions["live"].generation;
    let status = || h.registry.get("live").expect("registered").status();
    let spin = || {
        super::super::terminal_status::apply_terminal_state(
            &h.service.inner,
            "live",
            generation,
            (ThreadStatus::Working, ThreadAttention::Working),
        );
    };
    let interrupt = || h.service.inner.watch_terminal_interrupt("live");

    spin();
    interrupt();
    for _ in 0..30 {
        std::thread::sleep(Duration::from_millis(50));
        spin();
    }
    assert_eq!(status(), ThreadStatus::Working);

    let _ = h.drain_events();
    interrupt();
    h.wait_for_event(Duration::from_secs(10), |event| {
        event["type"] == "thread-state" && event["status"] == "idle"
    })
    .expect("idle once the spinner stops");
    h.service
        .dispatch("closeThread", &json!({"threadId":"live"}))
        .expect("stop");
}

#[test]
fn unhooked_terminals_drop_inherited_and_payload_hook_secrets() {
    let (h, cli) = scripted_provider(
        "qoder",
        "echo [%PORACODE_HOOK_SECRET%]>\"%~f0.env\"\r\n",
        "echo \"[$PORACODE_HOOK_SECRET]\" > \"$0.env\"",
    );
    h.service.set_extra_env(&BTreeMap::from([(
        "PORACODE_HOOK_SECRET".into(),
        "inherited".into(),
    )]));
    for id in ["inherited", "payload"] {
        let mut payload = start_payload(id, "qoder", json!({}));
        if id == "payload" {
            payload["env"] = json!({"PORACODE_HOOK_SECRET":"untrusted"});
        }
        h.run_terminal(&payload);
        let mut file = cli.path.clone().into_os_string();
        file.push(".env");
        assert_eq!(
            std::fs::read_to_string(&file).expect("recorded env").trim(),
            "[]"
        );
        std::fs::remove_file(file).expect("clear observation");
    }
}

#[test]
fn a_hooked_cli_reports_its_state_to_the_host() {
    let (h, cli) = scripted_provider(
        "qoder",
        "echo %PORACODE_HOOK_URL% %PORACODE_HOOK_SECRET%>\"%~f0.env\"\r\necho hooked\r\nset /p WAIT=",
        "echo \"$PORACODE_HOOK_URL $PORACODE_HOOK_SECRET\" > \"$0.env\"; echo hooked; read WAIT",
    );
    let resources = TempDir::new().expect("resources");
    let helpers = resources.path().join("wsl-helpers");
    let target = super::super::super::mcp::mcp_relay_target_triple();
    let binary = helpers.join("hook").join(target).join(if cfg!(windows) {
        "poracode-hook.exe"
    } else {
        "poracode-hook"
    });
    let spec = resources.path().join("agent-plugins/qoder/hook-spec.json");
    for file in [&binary, &spec] {
        std::fs::create_dir_all(file.parent().expect("parent")).expect("layout");
        std::fs::write(file, "").expect("packaged file");
    }
    *lock_unpoisoned(&h.service.inner.helpers_dir) = Some(helpers);
    let server = Arc::new(AppControlsMcpServer::new(
        "fixture".into(),
        "test".into(),
        Arc::clone(&h.db),
        Arc::clone(&h.events),
        Arc::new(
            crate::settings_authority::SettingsAuthority::open(h._dir.path()).expect("settings"),
        ),
        None,
    ));
    h.service.set_app_controls(Arc::clone(&server));
    create_thread(&h, "hooked", "qoder");
    let mut launch = start_payload("hooked", "qoder", json!({}));
    launch["env"] = json!({"PORACODE_HOOK_SECRET":"untrusted"});
    h.service
        .dispatch("startThread", &launch)
        .expect("start terminal thread");
    h.wait_for_event(Duration::from_secs(20), |event| {
        event["type"] == "thread-output"
            && event["data"].as_str().is_some_and(|d| d.contains("hooked"))
    })
    .expect("CLI output");

    let args = cli.args();
    let settings = args
        .split_whitespace()
        .skip_while(|arg| *arg != "--settings")
        .nth(1)
        .expect("settings file")
        .trim_matches('"');
    let settings: Value =
        serde_json::from_slice(&std::fs::read(settings).expect("settings")).expect("JSON");
    let stop = settings["hooks"]["Stop"][0]["hooks"][0]["command"]
        .as_str()
        .expect("Stop hook");
    assert!(
        stop.contains("poracode-hook") && stop.contains("hook-spec.json"),
        "{stop}"
    );
    assert!(stop.ends_with(" Stop"), "{stop}");

    let mut env_file = cli.path.clone().into_os_string();
    env_file.push(".env");
    let env = std::fs::read_to_string(env_file).expect("recorded env");
    let (url, secret) = env.trim().split_once(' ').expect("URL and secret");
    assert_eq!(secret, server.hook_ingress().expect("ingress").1);
    let (address, path) = url
        .trim_start_matches("http://")
        .split_once('/')
        .expect("URL");
    let post = |secret: &str| {
        let body = json!({"protocolVersion":1, "agentKind":"qoder", "pluginVersion":"1.0.0",
            "ts":1, "threadId":"hooked", "intent":"session.needs_approval", "extra":{}})
        .to_string();
        let mut stream = std::net::TcpStream::connect(address).expect("ingress");
        std::io::Write::write_all(
            &mut stream,
            format!(
                "POST /{path} HTTP/1.1\r\nHost: {address}\r\nAuthorization: Bearer {secret}\r\n\
                 Content-Length: {}\r\n\r\n{body}",
                body.len()
            )
            .as_bytes(),
        )
        .expect("request");
        // Like the forwarder, stop at the status line.
        let mut reply = String::new();
        std::io::BufRead::read_line(&mut std::io::BufReader::new(stream), &mut reply)
            .expect("reply");
        reply.split_whitespace().nth(1).map(str::to_owned)
    };
    let status = || h.registry.get("hooked").expect("registered").status();
    assert_eq!(post("wrong").as_deref(), Some("401"));
    assert_eq!(status(), ThreadStatus::Idle);
    assert_eq!(post(secret).as_deref(), Some("202"));
    assert_eq!(status(), ThreadStatus::NeedsApproval);
    h.service
        .dispatch("closeThread", &json!({"threadId":"hooked"}))
        .expect("stop");
    server.stop();
}

/// The fake CLI is a batch file on Windows, which a shell would re-parse.
#[test]
fn a_launch_prompt_is_an_argument_unless_a_shell_would_reparse_it() {
    // Windows types the prompt and then Enter, and a CLI that quits before both
    // are written fails the start. Keep it running until the start returns.
    let hold = ":hold\r\nif exist \"%~f0.go\" exit /b\r\nping -n 1 127.0.0.1 >nul\r\ngoto hold";
    let (h, cli) = scripted_provider("gemini", hold, "");
    create_thread(&h, "argv", "gemini");
    let mut payload = start_payload("argv", "gemini", json!({}));
    payload["prompt"] = json!("explain this");
    h.start_terminal(&payload);
    let mut go = cli.path.clone().into_os_string();
    go.push(".go");
    std::fs::write(go, "").expect("release the CLI");
    h.wait_for_cli_exit(&payload);
    let args = cli.args().replace('"', "");
    assert_eq!(
        args.contains("--prompt-interactive explain this"),
        cfg!(unix),
        "{args}"
    );
}

#[test]
fn a_typed_prompt_is_submitted_once_the_composer_is_up() {
    let (h, cli) = scripted_provider(
        "kimi",
        "echo ? for shortcuts\r\nset /p LINE=\r\ncall echo %%LINE%%>\"%~f0.typed\"\r\necho done",
        "echo '? for shortcuts'; read LINE; echo \"$LINE\" > \"$0.typed\"; echo done",
    );
    create_thread(&h, "typed", "kimi");
    let home = TempDir::new().expect("agent home");
    let mut payload = start_payload("typed", "kimi", json!({}));
    payload["env"] = json!({ "KIMI_CODE_HOME": home.path() });
    payload["prompt"] = json!("explain this");
    h.run_terminal(&payload);
    let mut typed = cli.path.clone().into_os_string();
    typed.push(".typed");
    let typed = std::fs::read_to_string(typed).expect("typed line");
    assert_eq!(typed.trim(), "explain this");
}

/// The line typed into the composer, unparsed by the shell.
const RECORD_TYPED_CMD: &str =
    "echo ? for shortcuts\r\nset /p LINE=\r\nset LINE>\"%~f0.typed\"\r\necho done";
const RECORD_TYPED_SH: &str =
    "echo '? for shortcuts'; read -r LINE; printf '%s' \"$LINE\" > \"$0.typed\"; echo done";

fn typed_line(cli: &FakeCli) -> String {
    let mut typed = cli.path.clone().into_os_string();
    typed.push(".typed");
    std::fs::read_to_string(typed).expect("typed line")
}

fn mention(text: &str) -> Value {
    json!([{"kind":"thread", "threadId":"other"}, {"kind":"text", "content":text}])
}

#[test]
fn a_terminal_mention_is_typed_as_an_instruction() {
    // The instruction has several lines and the script reads one, so it could quit
    // before Enter is written. Keep it running until the send returns.
    let hold_cmd = format!(
        "{RECORD_TYPED_CMD}\r\n:hold\r\nif exist \"%~f0.go\" exit /b\r\nping -n 1 127.0.0.1 >nul\r\ngoto hold"
    );
    let hold_sh = format!("{RECORD_TYPED_SH}; until [ -e \"$0.go\" ]; do sleep 0.05; done");
    let (h, cli) = scripted_provider("qoder", &hold_cmd, &hold_sh);
    let server = super::turns::offer_read_thread(&h);
    create_thread(&h, "mentions", "qoder");
    let payload = start_payload("mentions", "qoder", json!({}));
    h.start_terminal(&payload);
    h.wait_for_event(Duration::from_secs(20), |event| {
        event["type"] == "thread-state" && event["status"] != "launching"
    })
    .expect("running CLI");
    h.service
        .dispatch(
            "sendThreadInput",
            &json!({"threadId":"mentions", "prompt":"compare", "segments":mention(" compare"),
                "config":{}}),
        )
        .expect("send");
    let mut go = cli.path.clone().into_os_string();
    go.push(".go");
    std::fs::write(go, "").expect("release the CLI");
    h.wait_for_cli_exit(&payload);
    let typed = typed_line(&cli);
    assert!(typed.contains("read_thread"), "{typed}");
    assert!(!typed.contains("@thread"), "{typed}");
    server.stop();
}

#[test]
fn a_fork_without_read_thread_types_only_what_was_asked() {
    let (h, cli) = scripted_provider("kimi", RECORD_TYPED_CMD, RECORD_TYPED_SH);
    create_thread(&h, "forked", "kimi");
    let mut payload = start_payload("forked", "kimi", json!({}));
    payload["prompt"] = json!("carry on");
    payload["segments"] = mention("carry on");
    payload["mentionHandoff"] = json!(true);
    h.run_terminal(&payload);
    let typed = typed_line(&cli);
    assert!(typed.contains("carry on"), "{typed}");
    assert!(!typed.contains("thread"), "{typed}");
}

#[test]
fn a_session_fx_lists_after_the_launch_is_saved() {
    let new = r#"{"kind":"sessions","sessions":[{"id":"fx-new","created_at_ms":4102444800000}]}"#;
    let none = r#"{"kind":"sessions","sessions":[]}"#;
    let (h, _cli) = scripted_provider(
        "fx",
        &format!(
            "if \"%1\"==\"sessions\" goto list\r\necho {new}>\"%~f0.sessions\"\r\necho done\r\nexit /b 0\r\n:list\r\nif exist \"%~f0.sessions\" (type \"%~f0.sessions\") else (echo {none})"
        ),
        &format!(
            "if [ \"$1\" = sessions ]; then cat \"$0.sessions\" 2>/dev/null || echo '{none}'; exit 0; fi\necho '{new}' > \"$0.sessions\"; echo done"
        ),
    );
    create_thread(&h, "listed", "fx");
    h.run_terminal(&start_payload("listed", "fx", json!({})));
    h.wait_for_event(Duration::from_secs(20), |event| {
        event["sessionRef"]["providerSessionId"] == "fx-new"
    })
    .expect("saved session");
}

#[test]
fn input_to_a_terminal_that_just_exited_is_ignored() {
    let (h, _cli) = fake_provider("gemini");
    create_thread(&h, "gone", "gemini");
    h.run_terminal(&start_payload("gone", "gemini", json!({})));
    h.service
        .write_terminal(&json!({"threadId":"gone", "data":"x"}))
        .expect("ignored");
}

/// A CLI whose hooks live in the user's own settings reports only once the
/// user installed them.
#[test]
fn installed_user_hooks_give_the_launch_its_ingress() {
    let (h, cli) = scripted_provider(
        "copilot",
        "echo [%PORACODE_HOOK_URL%]>\"%~f0.env\"\r\necho hooked\r\nset /p WAIT=",
        "echo \"[$PORACODE_HOOK_URL]\" > \"$0.env\"; echo hooked; read WAIT",
    );
    let resources = TempDir::new().expect("resources");
    let helpers = resources.path().join("wsl-helpers");
    let target = super::super::super::mcp::mcp_relay_target_triple();
    let binary = helpers.join("hook").join(target).join(if cfg!(windows) {
        "poracode-hook.exe"
    } else {
        "poracode-hook"
    });
    for file in [
        binary,
        resources
            .path()
            .join("agent-plugins/copilot/hook-spec.json"),
        resources.path().join("agent-plugins/copilot/plugin.json"),
    ] {
        std::fs::create_dir_all(file.parent().expect("parent")).expect("layout");
        std::fs::write(file, "{}").expect("packaged file");
    }
    let home = resources.path().join("home");
    *lock_unpoisoned(&h.service.inner.helpers_dir) = Some(helpers);
    *lock_unpoisoned(&h.service.inner.hook_home) = Some(home);
    let server = Arc::new(AppControlsMcpServer::new(
        "fixture".into(),
        "test".into(),
        Arc::clone(&h.db),
        Arc::clone(&h.events),
        Arc::new(
            crate::settings_authority::SettingsAuthority::open(h._dir.path()).expect("settings"),
        ),
        None,
    ));
    h.service.set_app_controls(Arc::clone(&server));
    // By URL, so that a value inherited from the shell running the tests does
    // not count.
    let (ingress, _) = server.hook_ingress().expect("ingress");
    let ingress_of = |thread: &str| {
        let mut env_file = cli.path.clone().into_os_string();
        env_file.push(".env");
        let _ = std::fs::remove_file(&env_file);
        create_thread(&h, thread, "copilot");
        h.service
            .dispatch("startThread", &start_payload(thread, "copilot", json!({})))
            .expect("start terminal thread");
        h.wait_for_event(Duration::from_secs(20), |event| {
            event["type"] == "thread-output"
                && event["threadId"] == thread
                && event["data"].as_str().is_some_and(|d| d.contains("hooked"))
        })
        .expect("CLI output");
        let recorded = std::fs::read_to_string(env_file).expect("recorded env");
        h.service
            .dispatch("closeThread", &json!({"threadId": thread}))
            .expect("stop");
        recorded
    };

    let before = ingress_of("before");
    assert!(!before.contains(&ingress), "{before}");
    h.service
        .inner
        .hook_plugins()
        .install("copilot", &json!({"kind": "native"}))
        .expect("install");
    let after = ingress_of("after");
    assert!(after.contains(&ingress), "{after}");
}

/// Every launch of an enforced mock session is refused before the CLI starts.
#[test]
fn a_mock_session_starts_no_agent_process() {
    use crate::native_supervisor::execd_client::{ExecdClient, ExecdClientConfig};
    use crate::native_supervisor::launch_guard::LaunchGuard;
    use crate::native_supervisor::providers::ProviderExecutor;
    use crate::native_supervisor::providers::one_shot::{
        OneShotLane, OneShotRequest, OneShotSelection, ProviderProfile,
    };
    use crate::native_supervisor::sidecar_host::{SidecarHostConfig, SidecarManager};

    let cli = FakeCli::new("", "");
    let dir = TempDir::new().expect("host dir");
    let db = Arc::new(EmbeddedDb::open(&dir.path().join("state.sqlite")).expect("db"));
    let execd = Arc::new(
        ExecdClient::new(ExecdClientConfig::direct_only(dir.path().join("execd")))
            .expect("direct execd"),
    );

    let host = crate::native_supervisor::NativeSupervisor::with_components_full(
        dir.path().to_path_buf(),
        Arc::clone(&db),
        Arc::new(EventBus::new()),
        Arc::new(TerminalScrollbackPersistence::with_defaults(Arc::clone(
            &db,
        ))),
        Arc::new(SupervisorSessionRegistry::new()),
        Arc::clone(&execd),
        None,
        None,
        None,
        LaunchGuard::REFUSE,
    );
    host.set_skill_home(dir.path().join("home"));
    for presentation in ["terminal", "gui"] {
        let mut payload = start_payload(presentation, "gemini", json!({}));
        payload["presentationMode"] = json!(presentation);
        payload["commandOverride"] = json!(cli.path);
        let error = host
            .dispatch("startThread", &payload)
            .expect("startThread is handled")
            .expect_err("a mock session starts no thread");
        assert!(
            error.to_string().contains("mock QA session"),
            "{presentation}: {error}"
        );
        assert!(host.sessions().get(presentation).is_none());
    }
    // Rewriting skills can list the provider's plugins through its CLI.
    let skill = json!([{
        "kind": "skill", "name": "shipped",
        "path": dir.path().join("skills/shipped/SKILL.md").to_string_lossy(),
    }]);
    let kept = host.thread_sessions().launch_skill_segments(
        "terminal",
        "codex",
        &json!({ "kind": "posix", "path": dir.path().to_string_lossy() }),
        &json!({}),
        true,
        Some(skill.clone()),
    );
    assert_eq!(kept, Some(skill));

    let dispatcher = Arc::new(
        ProviderRuntimeDispatcher::from_manifests(vec![AcpProviderManifest {
            binary: cli.path.to_string_lossy().into_owned(),
            ..fake_manifest("fx")
        }])
        .expect("dispatcher"),
    );
    let executor = ProviderExecutor::new(
        execd,
        Arc::new(SidecarManager::new(SidecarHostConfig::new())),
        dispatcher,
    );
    let request = OneShotRequest {
        kind: "fx".to_owned(),
        cwd: std::env::temp_dir().to_string_lossy().into_owned(),
        selection: OneShotSelection::default(),
        resume: None,
        prompt: "Name this thread".to_owned(),
        lane: OneShotLane::Detached,
        profile: ProviderProfile::default(),
    };
    let ask = |executor: &ProviderExecutor| {
        executor.run_one_shot(&request, Arc::default(), Duration::from_secs(20))
    };
    let guarded = executor.with_launch_guard(LaunchGuard::REFUSE);
    let error = ask(&guarded).expect_err("a mock session asks no model");
    assert!(error.contains("mock QA session"), "{error}");
    assert!(!cli.started(), "the CLI was started");

    // The same request reaches the CLI once launches are allowed.
    let asked = ask(&guarded.with_launch_guard(LaunchGuard::default()));
    assert!(
        cli.started(),
        "the fake CLI records its launches: {asked:?}"
    );
}

#[test]
fn a_utility_prompt_gets_the_project_shell_environment() {
    use crate::native_supervisor::detection::binary::project_env::with_test_shell_env;
    use crate::native_supervisor::providers::ProviderExecutor;
    use crate::native_supervisor::providers::one_shot::{
        OneShotLane, OneShotRequest, OneShotSelection, ProviderProfile,
    };
    use crate::native_supervisor::sidecar_host::{SidecarHostConfig, SidecarManager};

    let cli = FakeCli::new(
        "echo [%SHELL_MARKER%]>\"%~f0.env\"",
        "echo \"[$SHELL_MARKER]\" > \"$0.env\"",
    );
    let dir = TempDir::new().expect("host dir");
    let execd = Arc::new(
        ExecdClient::new(ExecdClientConfig::direct_only(dir.path().join("execd")))
            .expect("direct execd"),
    );
    let dispatcher = Arc::new(
        ProviderRuntimeDispatcher::from_manifests(vec![AcpProviderManifest {
            binary: cli.path.to_string_lossy().into_owned(),
            ..fake_manifest("fx")
        }])
        .expect("dispatcher"),
    );
    let executor = ProviderExecutor::new(
        execd,
        Arc::new(SidecarManager::new(SidecarHostConfig::new())),
        dispatcher,
    );
    let request = OneShotRequest {
        kind: "fx".to_owned(),
        cwd: dir.path().to_string_lossy().into_owned(),
        selection: OneShotSelection::default(),
        resume: None,
        prompt: "Name this thread".to_owned(),
        lane: OneShotLane::Detached,
        profile: ProviderProfile::default(),
    };
    let asked = with_test_shell_env(&[("SHELL_MARKER", "from-the-shell")], || {
        executor.run_one_shot(&request, Arc::default(), Duration::from_secs(20))
    });
    let mut file = cli.path.clone().into_os_string();
    file.push(".env");
    let seen = std::fs::read_to_string(file).unwrap_or_else(|_| panic!("no launch: {asked:?}"));
    assert!(seen.contains("[from-the-shell]"), "{seen}");
}

#[test]
fn a_profile_only_chat_can_apply_does_not_run_in_a_terminal() {
    let (h, cli) = (Harness::new(vec![]), FakeCli::new("", ""));
    h.db.update_shared_settings(
        &json!({"agentInstances":
            {"review":{"driver":"devin", "config":{"agentType":"review"}}}}),
        None,
        &h.events,
    )
    .expect("settings");
    let mut payload = start_payload("t-review", "devin:review", json!({}));
    payload["agentInstanceId"] = json!("review");
    payload["commandOverride"] = json!(cli.path);
    let error = h
        .service
        .dispatch("startThread", &payload)
        .expect_err("refused");
    assert!(error.contains("root agent type"), "{error}");
    assert!(!cli.started());
}
