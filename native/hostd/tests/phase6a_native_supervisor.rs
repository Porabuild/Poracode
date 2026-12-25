#![allow(clippy::expect_used, clippy::unwrap_used, clippy::panic)]

use std::io::{BufRead, BufReader, Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::path::Path;
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::{Arc, mpsc};
use std::time::{Duration, Instant};

use poracode_hostd::app_controls::AppControlsMcpServer;
use poracode_hostd::db::EmbeddedDb;
use poracode_hostd::desktop_ipc::protocol::{
    BackendHostInitializePayload, BackendHostOutboundMessage, BackendHostRequest,
    BackendServiceCall, DesktopInitConfig, DesktopIpcClient, SupervisorInitConfig,
    SupervisorRequest,
};
use poracode_hostd::events::{BusMessage, EventBus};
use poracode_hostd::native_supervisor::NativeSupervisor;
use poracode_hostd::scrollback::TerminalScrollbackPersistence;
use poracode_hostd::supervisor_core::SupervisorSessionRegistry;
use serde_json::{Value, json};

fn line_reader<R: Read + Send + 'static>(reader: R) -> mpsc::Receiver<String> {
    let (tx, rx) = mpsc::channel();
    std::thread::spawn(move || {
        let mut buffered = BufReader::new(reader);
        let mut line = String::new();
        loop {
            line.clear();
            match buffered.read_line(&mut line) {
                Ok(0) | Err(_) => return,
                Ok(_) => {
                    if tx.send(line.trim_end_matches('\n').to_owned()).is_err() {
                        return;
                    }
                }
            }
        }
    });
    rx
}

struct RunningProcess {
    child: Child,
    stdin: Option<ChildStdin>,
    ready: Value,
}

impl RunningProcess {
    fn shutdown(mut self) {
        drop(self.stdin.take());
        let deadline = Instant::now() + Duration::from_secs(10);
        while Instant::now() < deadline {
            if let Ok(Some(_)) = self.child.try_wait() {
                return;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

fn spawn_desktop_ipc(root: &Path, agent_seed: Option<&Path>) -> RunningProcess {
    let home = root.join("home");
    std::fs::create_dir_all(&home).expect("mkdir home");
    let mut command = Command::new(env!("CARGO_BIN_EXE_poracode-hostd"));
    if let Some(seed) = agent_seed {
        command
            .env("PORACODE_IS_DEV", "1")
            .env("PORACODE_DEV_AGENT_STATUS_SEED", seed);
    }
    let mut child = command
        .args(["--desktop-ipc", "--root"])
        .arg(root)
        .arg("--exit-on-stdin-eof")
        .env("USERPROFILE", &home)
        .env("HOME", &home)
        .env("PORACODE_MOCK_AGENTS", "1")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn desktop-ipc hostd");
    let stdin = child.stdin.take();
    let stdout = child.stdout.take().expect("stdout");
    let ready_line = line_reader(stdout)
        .recv_timeout(Duration::from_secs(30))
        .expect("desktop-ipc ready line");
    let ready: Value = serde_json::from_str(&ready_line).expect("ready json");
    assert_eq!(ready["type"], "ready", "{ready}");
    RunningProcess {
        child,
        stdin,
        ready,
    }
}

fn spawn_serve(root: &Path) -> RunningProcess {
    let home = root.join("home");
    std::fs::create_dir_all(&home).expect("mkdir home");
    let mut child = Command::new(env!("CARGO_BIN_EXE_poracode-hostd"))
        .args([
            "--serve",
            "--mint-pairing-token",
            "--exit-on-stdin-eof",
            "--root",
        ])
        .arg(root)
        .env("USERPROFILE", &home)
        .env("HOME", &home)
        .env("PORACODE_MOCK_AGENTS", "1")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn serve hostd");
    let stdin = child.stdin.take();
    let stdout = child.stdout.take().expect("stdout");
    let ready_line = line_reader(stdout)
        .recv_timeout(Duration::from_secs(30))
        .expect("serve ready line");
    let ready: Value = serde_json::from_str(&ready_line).expect("ready json");
    assert_eq!(ready["type"], "ready", "{ready}");
    RunningProcess {
        child,
        stdin,
        ready,
    }
}

fn desktop_request_reply(
    client: &mut DesktopIpcClient,
    request: &BackendHostRequest,
) -> Result<Value, String> {
    let id = request.id().to_owned();
    client.send_request(request).expect("send desktop request");
    loop {
        match client
            .recv_timeout(Duration::from_secs(15))
            .expect("recv desktop outbound")
        {
            BackendHostOutboundMessage::Reply { reply_to, outcome } if reply_to == id => {
                return outcome;
            }
            BackendHostOutboundMessage::NativeEvent { .. }
            | BackendHostOutboundMessage::NativeThreadActivity { .. } => continue,
            other => panic!("unexpected outbound frame while awaiting reply {id}: {other:?}"),
        }
    }
}

fn http_req(
    addr: &str,
    method: &str,
    path: &str,
    bearer: Option<&str>,
    extra_headers: &[(&str, &str)],
    body: Option<Value>,
) -> (u16, Value) {
    let target: SocketAddr = addr.parse().expect("socket addr");
    let mut stream = TcpStream::connect_timeout(&target, Duration::from_secs(10)).expect("connect");
    stream
        .set_read_timeout(Some(Duration::from_secs(10)))
        .expect("timeout");
    let payload = body.map(|v| v.to_string()).unwrap_or_default();
    let mut head = format!("{method} {path} HTTP/1.1\r\nHost: {addr}\r\nConnection: close\r\n");
    if let Some(tok) = bearer {
        head.push_str(&format!("Authorization: Bearer {tok}\r\n"));
    }
    for (k, v) in extra_headers {
        head.push_str(&format!("{k}: {v}\r\n"));
    }
    if !payload.is_empty() {
        head.push_str(&format!(
            "Content-Type: application/json\r\nContent-Length: {}\r\n",
            payload.len()
        ));
    }
    head.push_str("\r\n");
    stream.write_all(head.as_bytes()).expect("write head");
    if !payload.is_empty() {
        stream.write_all(payload.as_bytes()).expect("write body");
    }
    stream.flush().expect("flush");
    let mut raw = String::new();
    stream.read_to_string(&mut raw).expect("read response");
    let status = raw
        .lines()
        .next()
        .expect("status line")
        .split_whitespace()
        .nth(1)
        .expect("status code")
        .parse::<u16>()
        .expect("u16");
    let body_text = raw.split("\r\n\r\n").nth(1).unwrap_or("{}");
    let json_val: Value = serde_json::from_str(body_text).unwrap_or(json!({ "raw": body_text }));
    (status, json_val)
}

fn init_temp_git_repo(repo_dir: &Path) {
    std::fs::create_dir_all(repo_dir).expect("mkdir repo");
    for args in [
        ["init"].as_slice(),
        ["config", "user.email", "test@poracode.local"].as_slice(),
        ["config", "user.name", "Test User"].as_slice(),
    ] {
        let status = Command::new("git")
            .args(args)
            .current_dir(repo_dir)
            .status()
            .expect("run git");
        assert!(status.success(), "git {args:?} failed");
    }
    std::fs::write(repo_dir.join("README.md"), "# Phase 6a Repo\n").expect("write readme");
    for args in [
        ["add", "README.md"].as_slice(),
        ["commit", "-m", "initial commit"].as_slice(),
    ] {
        let status = Command::new("git")
            .args(args)
            .current_dir(repo_dir)
            .status()
            .expect("run git commit");
        assert!(status.success(), "git {args:?} failed");
    }
}

fn local_project_location(path: &Path) -> Value {
    json!({
        "kind": if cfg!(windows) { "windows" } else { "posix" },
        "path": path.to_string_lossy(),
    })
}

#[test]
fn closing_threads_retires_standalone_shells() {
    let dir = tempfile::tempdir().expect("tempdir");
    let db = Arc::new(EmbeddedDb::open(&dir.path().join("state.sqlite")).expect("open db"));
    let events = Arc::new(EventBus::new());
    let scrollback = Arc::new(TerminalScrollbackPersistence::with_defaults(Arc::clone(
        &db,
    )));
    let supervisor = NativeSupervisor::new_direct(
        dir.path().to_path_buf(),
        db,
        Arc::clone(&events),
        scrollback,
        Arc::new(SupervisorSessionRegistry::new()),
    );
    let (subscription, messages) = events.subscribe_v3(true);

    for (method, shell_id) in [
        ("closeThread", "shell:close-thread"),
        ("closeThreadConfirmed", "shell:confirmed-thread"),
    ] {
        supervisor
            .try_dispatch(
                "startShell",
                &json!({
                    "shellId": shell_id,
                    "projectLocation": local_project_location(dir.path()),
                    "initialSize": { "cols": 80, "rows": 24 },
                }),
            )
            .expect("startShell handled")
            .expect("startShell");
        let shells = supervisor
            .try_dispatch("getTerminalShellSnapshots", &json!({}))
            .expect("snapshots handled")
            .expect("snapshots");
        assert!(
            shells
                .as_array()
                .expect("shells")
                .iter()
                .any(|s| s["terminalId"] == shell_id)
        );

        let result = supervisor
            .try_dispatch(method, &json!({ "threadId": shell_id }))
            .expect("close handled")
            .expect("close shell thread");
        assert_eq!(messages.try_iter().filter(|message| matches!(message,
            BusMessage::Shared(_, event) | BusMessage::Desktop(_, event)
            if event["type"] == "cross-host-thread-grants-retired" && event["threadId"] == shell_id
        )).count(), 1);
        if method == "closeThreadConfirmed" {
            assert_eq!(result, json!({ "confirmed": true }));
        } else {
            assert_eq!(result, Value::Null);
        }
        let shells = supervisor
            .try_dispatch("getTerminalShellSnapshots", &json!({}))
            .expect("snapshots handled")
            .expect("snapshots");
        assert!(
            !shells
                .as_array()
                .expect("shells")
                .iter()
                .any(|s| s["terminalId"] == shell_id)
        );
        let usage = supervisor
            .try_dispatch("getResourceAdmissionStatus", &json!({}))
            .expect("usage handled")
            .expect("usage");
        assert_eq!(usage["usage"]["terminalShells"]["retiring"], 0);
    }
    events.unsubscribe(&subscription);
    supervisor.clean_shutdown();
}

#[test]
fn desktop_ipc_reconciles_pending_approval_before_ready() {
    let dir = tempfile::tempdir().expect("tempdir");
    let root = dir.path();
    let path = root.join("state.sqlite");
    let db = EmbeddedDb::open(&path).expect("open db");
    db.clean_shutdown();
    drop(db);
    let conn = rusqlite::Connection::open(&path).expect("open seed");
    conn.execute_batch("
        INSERT INTO projects(id,name,location_kind,location_path,created_at)
          VALUES ('p','test','posix','/tmp','2026-01-01');
        INSERT INTO threads(id,project_id,title,agent_kind,config,status,attention,created_at,updated_at)
          VALUES ('t','p','test','test','{}','needs_approval','working','2026-01-01','2026-01-01');
    ").expect("seed stale approval");
    drop(conn);
    let host = spawn_desktop_ipc(root, None);
    let row: (String, String, Option<String>) = rusqlite::Connection::open(&path)
        .expect("open")
        .query_row(
            "SELECT status,attention,interrupted_turn FROM threads WHERE id='t'",
            [],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .expect("read reconciled thread");
    host.shutdown();
    assert_eq!(
        row,
        ("inactive".into(), "none".into(), Some("restart".into()))
    );
}

#[test]
fn desktop_ipc_starts_with_zero_node_processes_and_serves_native_rpcs() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let root = tmp.path().join("desktop-root");
    let repo_dir = tmp.path().join("sample-repo");
    std::fs::create_dir_all(&root).expect("mkdir root");
    std::fs::write(
        root.join("settings.json"),
        serde_json::to_string(&json!({ "windowsShellArguments": "-NoProfile" }))
            .expect("serialize settings"),
    )
    .expect("write test settings.json");
    let agent_seed = tmp.path().join("installed-agents.json");
    std::fs::write(
        &agent_seed,
        json!({ "version": 99, "wsl": [], "windows": [{
            "kind": "claude", "installed": true, "version": "2.1.0",
            "providerMetadata": { "authenticatedAs": "someone@example.test" },
        }] })
        .to_string(),
    )
    .expect("write installed agents");
    init_temp_git_repo(&repo_dir);

    let db_path = root.join("state.sqlite").to_string_lossy().into_owned();
    let proc1 = spawn_desktop_ipc(&root, Some(&agent_seed));
    let ipc_info = &proc1.ready["desktopIpc"];
    let ipc_addr: SocketAddr = format!(
        "{}:{}",
        ipc_info["host"].as_str().expect("ipc host"),
        ipc_info["port"].as_u64().expect("ipc port")
    )
    .parse()
    .expect("parse ipc addr");
    let token = ipc_info["token"].as_str().expect("ipc token").to_owned();

    let mut client = DesktopIpcClient::connect_tcp(ipc_addr, "host", "supervisor", Some(&token))
        .expect("connect desktop ipc");

    // Initialize pointing supervisorPath to a nonexistent path — proving Phase 6a
    // boots and operates natively without launching supervisor.cjs or Node.
    let init_res = desktop_request_reply(
        &mut client,
        &BackendHostRequest::Initialize {
            id: "init-6a".into(),
            payload: BackendHostInitializePayload {
                base_dir: root.to_string_lossy().into_owned(),
                db_path,
                supervisor: SupervisorInitConfig {
                    app_version: "2.0.0-phase6a".into(),
                    is_dev: true,
                    supervisor_path: root
                        .join("nonexistent-supervisor.cjs")
                        .to_string_lossy()
                        .into_owned(),
                    wsl_helpers_dir: root.join("wsl").to_string_lossy().into_owned(),
                    bundled_skills_dir: None,
                    bundled_plugins_dir: None,
                    secret_storage_key: "BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc=".into(),
                    prefer_ui_responsiveness: Some(true),
                },
                desktop: Some(DesktopInitConfig {
                    channel: "stable".into(),
                    settings_path: root.join("settings.json").to_string_lossy().into_owned(),
                    local_control: None,
                    dev_server_url: None,
                    data_fence_path: None,
                    environment_assets: None,
                    host_capabilities: None,
                    computer_use: None,
                }),
            },
        },
    )
    .expect("initialize succeeds");
    assert!(init_res.is_null());

    // start-supervisor must succeed natively without spawning Node or supervisor.cjs.
    let start_res = desktop_request_reply(
        &mut client,
        &BackendHostRequest::StartSupervisor {
            id: "start-sup-6a".into(),
            extra_env: Default::default(),
        },
    )
    .expect("start-supervisor succeeds natively");
    assert!(start_res.is_null());

    // A mock session keeps the installed app's agents through a full refresh,
    // saves nothing personal about them, and never updates a real CLI.
    let mut call = |id: &str, type_: &str, payload: Value| {
        desktop_request_reply(
            &mut client,
            &BackendHostRequest::CallSupervisor {
                id: id.into(),
                payload: SupervisorRequest {
                    id: id.into(),
                    type_: type_.into(),
                    payload,
                },
            },
        )
    };
    let refreshed = call("rpc-agents", "refreshAgentStatuses", json!({})).expect("refresh agents");
    let installed: Vec<_> = refreshed["windows"]
        .as_array()
        .expect("agents")
        .iter()
        .filter(|agent| agent["installed"] == true)
        .map(|agent| (agent["kind"].as_str(), agent["version"].as_str()))
        .collect();
    assert_eq!(installed, [(Some("claude"), Some("2.1.0"))]);
    let saved = std::fs::read_to_string(root.join("cache/agent-status-cache.json"))
        .expect("saved agent statuses");
    assert!(!saved.contains("someone@example.test"));
    // A WSL target has nothing to run here, should the refusal ever regress.
    let refused = call(
        "rpc-update",
        "updateAgentBinary",
        json!({ "agentKind": "claude", "envKind": "wsl", "wslDistro": "none" }),
    )
    .expect_err("mock sessions refuse updates");
    assert!(refused.contains("mock agents"), "{refused}");

    let refused = call(
        "rpc-packages",
        "manageAgentPlugins",
        json!({ "agentKind": "opencode", "action": "list", "env": { "kind": "native" } }),
    )
    .expect_err("mock sessions never list packages through the CLI");
    assert!(refused.contains("mock agents"), "{refused}");

    let location = local_project_location(&repo_dir);

    // Git status
    let git_status = desktop_request_reply(
        &mut client,
        &BackendHostRequest::CallSupervisor {
            id: "rpc-git-status".into(),
            payload: SupervisorRequest {
                id: "s-git".into(),
                type_: "getGitStatus".into(),
                payload: json!({ "projectLocation": location }),
            },
        },
    )
    .expect("getGitStatus");
    assert_eq!(git_status["isRepo"], json!(true), "{git_status}");

    // Project tree & file CRUD
    let tree = desktop_request_reply(
        &mut client,
        &BackendHostRequest::CallSupervisor {
            id: "rpc-tree".into(),
            payload: SupervisorRequest {
                id: "s-tree".into(),
                type_: "listProjectTree".into(),
                payload: json!({ "projectLocation": location }),
            },
        },
    )
    .expect("listProjectTree");
    assert!(
        tree["entries"]
            .as_array()
            .is_some_and(|arr| arr.iter().any(|e| e["name"] == "README.md")),
        "{tree}"
    );

    let _ = desktop_request_reply(
        &mut client,
        &BackendHostRequest::CallSupervisor {
            id: "rpc-create".into(),
            payload: SupervisorRequest {
                id: "s-create".into(),
                type_: "createProjectEntry".into(),
                payload: json!({
                    "projectLocation": location,
                    "path": "notes.txt",
                    "type": "file",
                }),
            },
        },
    )
    .expect("createProjectEntry");

    let initial_read = desktop_request_reply(
        &mut client,
        &BackendHostRequest::CallSupervisor {
            id: "rpc-read-1".into(),
            payload: SupervisorRequest {
                id: "s-read-1".into(),
                type_: "readProjectFile".into(),
                payload: json!({ "projectLocation": location, "path": "notes.txt" }),
            },
        },
    )
    .expect("readProjectFile initial");
    let mtime_ms = initial_read["modifiedAtMs"].as_f64().expect("modifiedAtMs");

    let _ = desktop_request_reply(
        &mut client,
        &BackendHostRequest::CallSupervisor {
            id: "rpc-write".into(),
            payload: SupervisorRequest {
                id: "s-write".into(),
                type_: "writeProjectFile".into(),
                payload: json!({
                    "projectLocation": location,
                    "path": "notes.txt",
                    "content": "hello from native supervisor\n",
                    "baseModifiedAtMs": mtime_ms,
                }),
            },
        },
    )
    .expect("writeProjectFile");

    let read_back = desktop_request_reply(
        &mut client,
        &BackendHostRequest::CallSupervisor {
            id: "rpc-read-2".into(),
            payload: SupervisorRequest {
                id: "s-read-2".into(),
                type_: "readProjectFile".into(),
                payload: json!({ "projectLocation": location, "path": "notes.txt" }),
            },
        },
    )
    .expect("readProjectFile updated");
    assert_eq!(
        read_back["content"],
        json!("hello from native supervisor\n"),
        "{read_back}"
    );

    // Skills, plugins, MCP OAuth status, resource admission
    let skills = desktop_request_reply(
        &mut client,
        &BackendHostRequest::CallSupervisor {
            id: "rpc-skills".into(),
            payload: SupervisorRequest {
                id: "s-skills".into(),
                type_: "scanSkills".into(),
                payload: json!({ "projectLocation": location }),
            },
        },
    )
    .expect("scanSkills");
    assert!(skills["skills"].is_array(), "{skills}");

    let plugins = desktop_request_reply(
        &mut client,
        &BackendHostRequest::CallSupervisor {
            id: "rpc-plugins".into(),
            payload: SupervisorRequest {
                id: "s-plugins".into(),
                type_: "listPlugins".into(),
                payload: json!({ "projectLocation": location }),
            },
        },
    )
    .expect("listPlugins");
    assert!(plugins["plugins"].is_array(), "{plugins}");

    let oauth = desktop_request_reply(
        &mut client,
        &BackendHostRequest::CallSupervisor {
            id: "rpc-oauth".into(),
            payload: SupervisorRequest {
                id: "s-oauth".into(),
                type_: "getMcpOauthStatus".into(),
                payload: json!({}),
            },
        },
    )
    .expect("getMcpOauthStatus");
    assert!(oauth.is_object(), "{oauth}");

    let admission = desktop_request_reply(
        &mut client,
        &BackendHostRequest::CallSupervisor {
            id: "rpc-adm".into(),
            payload: SupervisorRequest {
                id: "s-adm".into(),
                type_: "getResourceAdmissionStatus".into(),
                payload: json!({}),
            },
        },
    )
    .expect("getResourceAdmissionStatus");
    assert!(admission["policy"].is_object(), "{admission}");
    assert!(admission["usage"].is_object(), "{admission}");

    // Skip host PowerShell user profile scripts so the test shell remains
    // hermetic against developer machine startup helpers on Windows.
    let _ = desktop_request_reply(
        &mut client,
        &BackendHostRequest::CallService {
            id: "svc-shell-args".into(),
            call: BackendServiceCall {
                name: "setSharedSettings".into(),
                payload: json!({ "windowsShellArguments": "-NoProfile" }),
            },
        },
    )
    .expect("setSharedSettings");

    // Shell lifecycle: startShell -> writeTerminal -> readTerminalScrollback -> close
    let _ = desktop_request_reply(
        &mut client,
        &BackendHostRequest::CallSupervisor {
            id: "rpc-shell-start".into(),
            payload: SupervisorRequest {
                id: "s-shell-start".into(),
                type_: "startShell".into(),
                payload: json!({
                    "shellId": "shell:phase6a-1",
                    "projectLocation": location,
                    "initialSize": { "cols": 80, "rows": 24 },
                }),
            },
        },
    )
    .expect("startShell");

    let _ = desktop_request_reply(
        &mut client,
        &BackendHostRequest::CallSupervisor {
            id: "rpc-shell-write".into(),
            payload: SupervisorRequest {
                id: "s-shell-write".into(),
                type_: "writeTerminal".into(),
                payload: json!({
                    "threadId": "shell:phase6a-1",
                    "data": "echo PHASE6A_PTY_OK\r",
                }),
            },
        },
    )
    .expect("writeTerminal");

    let mut saw_pty_echo = false;
    let deadline = Instant::now() + Duration::from_secs(15);
    while Instant::now() < deadline {
        let scroll = desktop_request_reply(
            &mut client,
            &BackendHostRequest::CallSupervisor {
                id: format!("rpc-scroll-{}", Instant::now().elapsed().as_nanos()),
                payload: SupervisorRequest {
                    id: "s-scroll".into(),
                    type_: "readTerminalScrollback".into(),
                    payload: json!({ "threadId": "shell:phase6a-1" }),
                },
            },
        )
        .expect("readTerminalScrollback");
        if scroll.as_str().unwrap_or("").contains("PHASE6A_PTY_OK") {
            saw_pty_echo = true;
            break;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    assert!(saw_pty_echo, "did not observe PTY echo from native shell");

    let close_res = desktop_request_reply(
        &mut client,
        &BackendHostRequest::CallSupervisor {
            id: "rpc-shell-close".into(),
            payload: SupervisorRequest {
                id: "s-shell-close".into(),
                type_: "controlWorkspaceTerminal".into(),
                payload: json!({
                    "version": 1,
                    "terminalId": "shell:phase6a-1",
                    "projectLocation": location,
                    "command": { "action": "close" },
                }),
            },
        },
    )
    .expect("controlWorkspaceTerminal close");
    assert_eq!(close_res["action"], json!("close"), "{close_res}");
    assert_eq!(close_res["confirmed"], json!(true), "{close_res}");

    let dispose_res = desktop_request_reply(
        &mut client,
        &BackendHostRequest::Dispose {
            id: "dispose-6a".into(),
        },
    )
    .expect("dispose");
    assert!(dispose_res.is_null());

    client.close();
    proc1.shutdown();
}

#[test]
fn http_v3_and_app_controls_route_natively_without_bridge() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let root = tmp.path().join("serve-root");
    let repo_dir = tmp.path().join("serve-repo");
    std::fs::create_dir_all(&root).expect("mkdir root");
    std::fs::write(
        root.join("settings.json"),
        serde_json::to_string(&json!({ "windowsShellArguments": "-NoProfile" }))
            .expect("serialize settings"),
    )
    .expect("write test settings.json");
    init_temp_git_repo(&repo_dir);

    let running = spawn_serve(&root);
    let addr = format!(
        "{}:{}",
        running.ready["host"].as_str().expect("host"),
        running.ready["port"].as_u64().expect("port")
    );
    let pairing = running.ready["pairingToken"]
        .as_str()
        .expect("pairingToken");
    let (status, ex_body) = http_req(
        &addr,
        "POST",
        "/oauth/token",
        None,
        &[],
        Some(json!({
            "grantType": "pairing-token",
            "credential": pairing,
        })),
    );
    assert_eq!(status, 200, "{ex_body}");
    let bearer = ex_body["access_token"]
        .as_str()
        .or_else(|| ex_body["accessToken"].as_str())
        .expect("access token")
        .to_owned();

    let location = local_project_location(&repo_dir);

    // POST /api/v1/supervisor/rpc works natively with no external supervisor bridge!
    let (status, body) = http_req(
        &addr,
        "POST",
        "/api/v1/supervisor/rpc",
        Some(&bearer),
        &[],
        Some(json!({
            "method": "getGitStatus",
            "payload": { "projectLocation": location },
        })),
    );
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["ok"], json!(true), "{body}");
    assert_eq!(body["result"]["isRepo"], json!(true), "{body}");

    let proto_ver = poracode_hostd::REMOTE_PROTOCOL_VERSION.to_string();
    let proto_header = &[("x-poracode-protocol-version", proto_ver.as_str())];

    // Remote-v3 /api/agent-statuses & /api/provider-usage route natively via NativeSupervisor
    let (status, statuses_body) = http_req(
        &addr,
        "GET",
        "/api/agent-statuses",
        Some(&bearer),
        proto_header,
        None,
    );
    assert_eq!(status, 200, "{statuses_body}");
    assert!(statuses_body["windows"].is_array(), "{statuses_body}");

    let (status, usage_body) = http_req(
        &addr,
        "GET",
        "/api/provider-usage",
        Some(&bearer),
        proto_header,
        None,
    );
    assert_eq!(status, 200, "{usage_body}");

    running.shutdown();

    // AppControlsMcpServer with supervisor_bridge = None routes supervisor tools natively
    let mcp_root = tmp.path().join("mcp-root");
    std::fs::create_dir_all(&mcp_root).expect("mkdir mcp");
    let db = Arc::new(EmbeddedDb::open(&mcp_root.join("state.sqlite")).expect("open db"));
    let events = Arc::new(EventBus::new());
    let scrollback = Arc::new(TerminalScrollbackPersistence::with_defaults(Arc::clone(
        &db,
    )));
    let sessions = Arc::new(SupervisorSessionRegistry::new());
    let settings = Arc::new(
        poracode_hostd::settings_authority::SettingsAuthority::open(&mcp_root).expect("settings"),
    );
    let native = Arc::new(NativeSupervisor::new_direct(
        mcp_root,
        db.clone(),
        events.clone(),
        scrollback,
        sessions,
    ));
    let seeded = Arc::clone(&db);
    let mcp = AppControlsMcpServer::new(
        "mcp-tok".to_owned(),
        "2.0.0".to_owned(),
        db,
        events,
        settings,
        None,
    )
    .with_native_supervisor(Arc::clone(&native));
    // The tools name a catalog project and the calling thread, never a path.
    seeded
        .execute_op(
            "upsert_project",
            &json!({"project": {"id": "p", "name": "Project", "location": location,
                "createdAt": "2026-01-01T00:00:00.000Z"}, "sortOrder": 0}),
        )
        .expect("seed project");
    let thread = json!({"id": "t", "projectId": "p", "title": "t", "agentKind": "sample",
        "config": {"model": "m"}, "status": "idle", "attention": "none",
        "canResumeWithConfig": false, "archived": false, "done": false, "starred": false,
        "presentationMode": "gui", "createdAt": "2026-01-01T00:00:00.000Z",
        "updatedAt": "2026-01-01T00:00:00.000Z"});
    seeded
        .upsert_thread(&thread, 0, &EventBus::new())
        .expect("seed thread");

    let mcp_headers = [
        ("authorization".to_owned(), "Bearer mcp-tok".to_owned()),
        ("host".to_owned(), "127.0.0.1".to_owned()),
    ];
    let init_body = json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "initialize",
        "params": {
            "protocolVersion": "2025-03-26",
            "clientInfo": { "name": "test", "version": "1.0" },
        }
    })
    .to_string();
    let init_resp = mcp.handle_http_request("POST", "/mcp", "", &mcp_headers, init_body.as_bytes());
    assert_eq!(
        init_resp.status,
        200,
        "{}",
        String::from_utf8_lossy(&init_resp.body)
    );

    let git_body = json!({
        "jsonrpc": "2.0",
        "id": 2,
        "method": "tools/call",
        "params": {
            "name": "git_status",
            "arguments": { "projectId": "p" },
        }
    })
    .to_string();
    let git_call = mcp.handle_http_request("POST", "/mcp", "", &mcp_headers, git_body.as_bytes());
    assert_eq!(
        git_call.status,
        200,
        "{}",
        String::from_utf8_lossy(&git_call.body)
    );
    let parsed_git: Value = serde_json::from_slice(&git_call.body).expect("mcp git json");
    assert!(
        parsed_git["result"]["isError"] != json!(true),
        "expected git_status MCP call to succeed natively: {parsed_git}"
    );

    let term_body = json!({
        "jsonrpc": "2.0",
        "id": 3,
        "method": "tools/call",
        "params": {
            "name": "list_terminals",
            "arguments": {},
        }
    })
    .to_string();
    let term_call = mcp.handle_http_request(
        "POST",
        "/mcp",
        "thread=t",
        &mcp_headers,
        term_body.as_bytes(),
    );
    assert_eq!(
        term_call.status,
        200,
        "{}",
        String::from_utf8_lossy(&term_call.body)
    );
    let parsed_term: Value = serde_json::from_slice(&term_call.body).expect("mcp term json");
    assert!(
        parsed_term["result"]["isError"] != json!(true),
        "expected list_terminals MCP call to succeed natively: {parsed_term}"
    );

    native.clean_shutdown();
}

#[cfg(unix)]
fn agent_outlives_the_host(script: impl Fn(&str) -> String) -> bool {
    use std::os::unix::fs::PermissionsExt;

    let tmp = tempfile::tempdir().expect("tempdir");
    let root = tmp.path().join("desktop-root");
    let home = root.join("home");
    let pid_file = tmp.path().join("agent.pid");
    let bin = home.join(".opencode2/node_modules/@opencode/cli/bin/opencode.exe");
    std::fs::create_dir_all(bin.parent().expect("bin dir")).expect("mkdir bin");
    let note_pid = format!(
        "echo $$ > '{0}.new'; mv '{0}.new' '{0}'",
        pid_file.display()
    );
    std::fs::write(&bin, format!("#!/bin/sh\n{}\n", script(&note_pid))).expect("write agent");
    std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o755)).expect("chmod agent");

    let mut child = Command::new(env!("CARGO_BIN_EXE_poracode-hostd"))
        .args(["--desktop-ipc", "--root"])
        .arg(&root)
        .arg("--exit-on-stdin-eof")
        .env("HOME", &home)
        .env("PATH", "/usr/bin:/bin")
        .env_remove("PORACODE_MOCK_AGENTS")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .expect("spawn desktop-ipc hostd");
    let stdin = child.stdin.take();
    let ready: Value = serde_json::from_str(
        &line_reader(child.stdout.take().expect("stdout"))
            .recv_timeout(Duration::from_secs(30))
            .expect("desktop-ipc ready line"),
    )
    .expect("ready json");
    let ipc = &ready["desktopIpc"];
    let addr: SocketAddr = format!(
        "{}:{}",
        ipc["host"].as_str().expect("ipc host"),
        ipc["port"].as_u64().expect("ipc port")
    )
    .parse()
    .expect("ipc addr");
    let running = RunningProcess {
        child,
        stdin,
        ready,
    };
    let mut client = DesktopIpcClient::connect_tcp(
        addr,
        "host",
        "supervisor",
        running.ready["desktopIpc"]["token"].as_str(),
    )
    .expect("connect desktop ipc");
    desktop_request_reply(
        &mut client,
        &BackendHostRequest::Initialize {
            id: "init".into(),
            payload: BackendHostInitializePayload {
                base_dir: root.to_string_lossy().into_owned(),
                db_path: root.join("state.sqlite").to_string_lossy().into_owned(),
                supervisor: SupervisorInitConfig {
                    app_version: "2.0.0".into(),
                    is_dev: true,
                    supervisor_path: root.join("none.cjs").to_string_lossy().into_owned(),
                    wsl_helpers_dir: root.join("wsl").to_string_lossy().into_owned(),
                    bundled_skills_dir: None,
                    bundled_plugins_dir: None,
                    secret_storage_key: "BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc=".into(),
                    prefer_ui_responsiveness: Some(true),
                },
                desktop: Some(DesktopInitConfig {
                    channel: "stable".into(),
                    settings_path: root.join("settings.json").to_string_lossy().into_owned(),
                    local_control: None,
                    dev_server_url: None,
                    data_fence_path: None,
                    environment_assets: None,
                    host_capabilities: None,
                    computer_use: None,
                }),
            },
        },
    )
    .expect("initialize");
    desktop_request_reply(
        &mut client,
        &BackendHostRequest::StartSupervisor {
            id: "start".into(),
            extra_env: Default::default(),
        },
    )
    .expect("start supervisor");
    client
        .send_request(&BackendHostRequest::CallSupervisor {
            id: "probe".into(),
            payload: SupervisorRequest {
                id: "probe".into(),
                type_: "probeSelectedAgent".into(),
                payload: json!({ "version": 1, "agentKind": "opencode" }),
            },
        })
        .expect("probe the agent");

    let deadline = Instant::now() + Duration::from_secs(20);
    let agent = loop {
        if let Ok(pid) = std::fs::read_to_string(&pid_file) {
            break pid.trim().to_owned();
        }
        assert!(Instant::now() < deadline, "the agent server never started");
        std::thread::sleep(Duration::from_millis(20));
    };
    let alive = || {
        Command::new("kill")
            .args(["-0", &agent])
            .stderr(Stdio::null())
            .status()
            .expect("kill -0")
            .success()
    };
    assert!(alive());

    running.shutdown();

    let deadline = Instant::now() + Duration::from_secs(2);
    while alive() && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(20));
    }
    let survived = alive();
    if survived {
        let _ = Command::new("kill").args(["-9", &agent]).status();
    }
    survived
}

#[cfg(unix)]
#[test]
fn quitting_while_an_agent_is_probed_leaves_no_agent_process() {
    // A server that never announces itself, like one still starting up.
    assert!(
        !agent_outlives_the_host(|note_pid| format!(
            "case \"$1\" in\n--version) echo 2.99.0 ;;\nserve) {note_pid}; exec sleep 60 ;;\nesac"
        )),
        "the probed agent outlived the host"
    );
}

#[cfg(unix)]
#[test]
fn quitting_while_an_agent_is_asked_for_its_version_leaves_no_process() {
    assert!(
        !agent_outlives_the_host(|note_pid| format!("{note_pid}; sleep 60")),
        "the version check outlived the host"
    );
}
