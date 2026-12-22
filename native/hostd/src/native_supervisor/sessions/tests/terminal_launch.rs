//! Terminal launches against a fake CLI that records what it was started with.

use std::time::Duration;

use super::*;

pub(super) struct FakeCli {
    pub(super) path: std::path::PathBuf,
    _dir: TempDir,
}

impl FakeCli {
    /// Appends one line of arguments per launch, then runs the extra script.
    fn new(cmd: &str, sh: &str) -> Self {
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
        std::fs::write(&path, body).expect("fake CLI");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755))
                .expect("executable");
        }
        Self { path, _dir: dir }
    }

    pub(super) fn args(&self) -> String {
        let mut file = self.path.clone().into_os_string();
        file.push(".args");
        std::fs::read_to_string(file).expect("recorded arguments")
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
        self.service
            .dispatch("startThread", payload)
            .expect("start terminal thread");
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

fn create_thread(h: &Harness, thread_id: &str, provider: &str) {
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
fn status_reports_move_a_running_terminal_thread() {
    let (h, _cli) = scripted_provider("gemini", "set /p WAIT=", "read WAIT");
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
        super::super::super::providers::terminal_provider("gemini")
            .expect("gemini")
            .status
            .osc,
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
    h.service
        .dispatch("closeThread", &json!({"threadId":"live"}))
        .expect("stop");
}
