#![allow(clippy::expect_used, clippy::unwrap_used, clippy::panic)]

use std::io::{BufRead, BufReader, Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::mpsc;
use std::time::Duration;

use poracode_hostd::desktop_ipc::protocol::{
    BackendDatabaseCall, BackendHostInitializePayload, BackendHostOutboundMessage,
    BackendHostRequest, BackendServiceCall, DesktopInitConfig, DesktopIpcClient,
    SupervisorInitConfig,
};
use poracode_hostd::settings_authority::SettingsAuthority;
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
        let deadline = std::time::Instant::now() + Duration::from_secs(10);
        while std::time::Instant::now() < deadline {
            if let Ok(Some(_)) = self.child.try_wait() {
                return;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

fn spawn_desktop_ipc(root: &Path) -> RunningProcess {
    let mut child = Command::new(env!("CARGO_BIN_EXE_poracode-hostd"))
        .args(["--desktop-ipc", "--root"])
        .env_remove("PORACODE_REMOTE_ACCESS_HOST")
        .env_remove("PORACODE_REMOTE_BIND_MODE")
        .env("PORACODE_REMOTE_ACCESS_ADVERTISED_HOST", "192.0.2.1")
        .env_remove("PORACODE_REMOTE_ACCESS_PORT")
        .env_remove("PORACODE_ALLOW_PLAINTEXT_LAN")
        .env_remove("PORACODE_REMOTE_TLS_CERT")
        .env_remove("PORACODE_REMOTE_TLS_KEY")
        .arg(root)
        .arg("--exit-on-stdin-eof")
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

fn spawn_serve(root: &Path, extra: &[&str]) -> RunningProcess {
    let mut child = Command::new(env!("CARGO_BIN_EXE_poracode-hostd"))
        .args(["--serve", "--root"])
        .arg(root)
        .args(extra)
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

#[test]
fn startup_refuses_unactivated_or_misplaced_root_manifest() {
    for mode in ["--serve", "--desktop-ipc"] {
        for staged in [true, false] {
            let tmp = tempfile::tempdir().expect("temporary profile");
            let namespace = tmp.path().join("profile");
            let root = tmp.path().join("profile.host-v1");
            std::fs::create_dir(&root).expect("create root");
            let data_root = if staged {
                root.clone()
            } else {
                tmp.path().join("other.host-v1")
            };
            let source = if staged {
                json!({
                    "kind": "offline-backup",
                    "activation": "required",
                    "receiptSha256": "a".repeat(64)
                })
            } else {
                json!({ "kind": "empty", "activation": "ready" })
            };
            std::fs::write(
                root.join("host-root.json"),
                json!({
                    "layoutVersion": 1,
                    "profileNamespace": namespace,
                    "dataRoot": data_root,
                    "createdAt": "2026-07-27T17:59:45.050Z",
                    "source": source
                })
                .to_string(),
            )
            .expect("write manifest");
            let mut child = Command::new(env!("CARGO_BIN_EXE_poracode-hostd"))
                .args([mode, "--root"])
                .arg(&root)
                .arg("--profile-namespace")
                .arg(&namespace)
                .arg("--exit-on-stdin-eof")
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::piped())
                .spawn()
                .expect("spawn host");
            let deadline = std::time::Instant::now() + Duration::from_secs(10);
            let status = loop {
                if let Some(status) = child.try_wait().expect("wait for host") {
                    break status;
                }
                if std::time::Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    panic!("{mode} did not stop after stdin EOF");
                }
                std::thread::sleep(Duration::from_millis(20));
            };
            let mut error = String::new();
            child
                .stderr
                .take()
                .expect("stderr")
                .read_to_string(&mut error)
                .expect("read stderr");
            assert!(!status.success(), "{mode} accepted invalid manifest");
            assert!(
                error.contains("host root manifest refused"),
                "{mode}: {error}"
            );
            assert!(!root.join("state.sqlite").exists(), "{mode} opened state");
        }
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
            .recv_timeout(Duration::from_secs(10))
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

struct WsClient {
    stream: TcpStream,
    leftover: Vec<u8>,
    pos: usize,
}

impl WsClient {
    fn read_bytes(&mut self, len: usize) -> Vec<u8> {
        let mut out = Vec::with_capacity(len);
        while out.len() < len {
            if self.pos < self.leftover.len() {
                let take = (self.leftover.len() - self.pos).min(len - out.len());
                out.extend_from_slice(&self.leftover[self.pos..self.pos + take]);
                self.pos += take;
            } else {
                let mut buf = [0u8; 4096];
                let n = self.stream.read(&mut buf).expect("ws read");
                assert!(n > 0, "ws EOF");
                self.leftover.clear();
                self.pos = 0;
                let need = len - out.len();
                let take = n.min(need);
                out.extend_from_slice(&buf[..take]);
                if take < n {
                    self.leftover.extend_from_slice(&buf[take..n]);
                }
            }
        }
        out
    }

    fn read_frame(&mut self) -> (u8, Vec<u8>) {
        let head = self.read_bytes(2);
        let opcode = head[0] & 0x0f;
        let len_byte = head[1] & 0x7f;
        let payload_len = match len_byte {
            126 => u16::from_be_bytes(self.read_bytes(2).try_into().expect("2 bytes")) as usize,
            127 => u64::from_be_bytes(self.read_bytes(8).try_into().expect("8 bytes")) as usize,
            n => n as usize,
        };
        let payload = self.read_bytes(payload_len);
        (opcode, payload)
    }

    fn read_json_event_until(&mut self, predicate: impl Fn(&Value) -> bool) -> Value {
        for _ in 0..32 {
            let (opcode, bytes) = self.read_frame();
            assert_eq!(opcode, 1, "expected text frame");
            let msg: Value = serde_json::from_slice(&bytes).expect("ws json");
            if predicate(&msg) {
                return msg;
            }
        }
        panic!("did not receive expected WS message");
    }
}

fn ws_connect(addr: &str, path: &str) -> WsClient {
    let target: SocketAddr = addr.parse().expect("addr");
    let mut stream = TcpStream::connect_timeout(&target, Duration::from_secs(10)).expect("connect");
    stream
        .set_read_timeout(Some(Duration::from_secs(10)))
        .expect("timeout");
    let req = format!(
        "GET {path} HTTP/1.1\r\nHost: localhost\r\nX-Poracode-Local-Events: v1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n"
    );
    stream.write_all(req.as_bytes()).expect("write ws");
    let mut raw = Vec::new();
    let mut buf = [0u8; 4096];
    let head_end = loop {
        if let Some(pos) = raw.windows(4).position(|w| w == b"\r\n\r\n") {
            break pos + 4;
        }
        let n = stream.read(&mut buf).expect("ws head");
        assert!(n > 0, "ws closed before upgrade");
        raw.extend_from_slice(&buf[..n]);
    };
    let head_str = String::from_utf8_lossy(&raw[..head_end]);
    assert!(head_str.starts_with("HTTP/1.1 101"), "{head_str}");
    let leftover = raw.split_off(head_end);
    WsClient {
        stream,
        leftover,
        pos: 0,
    }
}

#[test]
fn desktop_upgrades_lan_and_remembers_an_explicit_opt_out() {
    let root = tempfile::tempdir().expect("tempdir");
    let settings = root.path().join("settings.json");
    std::fs::write(
        &settings,
        br#"{"remoteAccessEnabled":true,"remoteAccessLanEnabled":true}"#,
    )
    .expect("seed existing LAN preference");
    let host = spawn_desktop_ipc(root.path());
    assert_eq!(host.ready["host"], "0.0.0.0");
    assert_eq!(host.ready["desktopIpc"]["host"], "127.0.0.1");
    let ipc = &host.ready["desktopIpc"];
    let addr = SocketAddr::from((
        [127, 0, 0, 1],
        u16::try_from(ipc["port"].as_u64().expect("IPC port")).expect("valid port"),
    ));
    let mut client = DesktopIpcClient::connect_tcp(
        addr,
        "host",
        "supervisor",
        Some(ipc["token"].as_str().expect("IPC token")),
    )
    .expect("connect");
    let mut call = |id: &str, name: &str, payload| {
        desktop_request_reply(
            &mut client,
            &BackendHostRequest::CallService {
                id: id.into(),
                call: BackendServiceCall {
                    name: name.into(),
                    payload,
                },
            },
        )
    };
    let info = call("pair", "getRemoteAccessPairing", json!({})).expect("initial pairing");
    assert_eq!(info["status"], "ready");
    assert_eq!(
        info["lanHttpBaseUrl"],
        format!("http://192.0.2.1:{}", host.ready["port"])
    );
    let disabled = call(
        "disable",
        "setRemoteAccessEnabled",
        json!({"enabled": false}),
    )
    .expect("disable remote access");
    assert_eq!(disabled["status"], "disabled");
    assert!(disabled.get("lanHttpBaseUrl").is_none());
    let restored = call("enable", "setRemoteAccessEnabled", json!({"enabled": true}))
        .expect("restore remote access");
    assert!(
        restored["lanHttpBaseUrl"]
            .as_str()
            .is_some_and(|url| url.starts_with("http://192.0.2.1:"))
    );
    let local = call(
        "off",
        "setRemoteAccessLanEnabled",
        json!({"enabled": false}),
    )
    .expect("turn off LAN");
    assert_eq!(local["status"], "ready");
    assert!(local.get("lanHttpBaseUrl").is_none());
    let endpoint = local["localHttpBaseUrl"]
        .as_str()
        .expect("local URL")
        .strip_prefix("http://")
        .expect("HTTP origin");
    TcpStream::connect(endpoint).expect("local listener survives LAN opt-out");
    client.close();
    host.shutdown();

    let saved: Value = serde_json::from_slice(&std::fs::read(&settings).expect("read settings"))
        .expect("parse settings");
    assert_eq!(saved["remoteAccessLanEnabled"], true);
    assert_eq!(saved["remoteAccessLanAllowed"], false);
    assert_eq!(saved["remoteAccessEnabled"], true);
    let restarted = spawn_desktop_ipc(root.path());
    assert_eq!(restarted.ready["host"], "127.0.0.1");
    restarted.shutdown();
}

#[test]
fn global_switch_gates_desktop_lan_even_with_retired_preferences() {
    for (enabled, legacy, expected) in [(false, true, "127.0.0.1"), (true, false, "0.0.0.0")] {
        let root = tempfile::tempdir().expect("tempdir");
        std::fs::write(
            root.path().join("settings.json"),
            json!({
                "remoteAccessEnabled": enabled, "remoteAccessLanEnabled": legacy,
            })
            .to_string(),
        )
        .expect("seed legacy preferences");
        let host = spawn_desktop_ipc(root.path());
        assert_eq!(host.ready["host"], expected);
        host.shutdown();
    }
}

#[test]
fn desktop_ipc_end_to_end_and_restart_recovery() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let root = tmp.path().join("desktop-root");
    std::fs::create_dir_all(&root).expect("mkdir");
    let db_path = root.join("state.sqlite").to_string_lossy().into_owned();

    let proc1 = spawn_desktop_ipc(&root);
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

    let init_res = desktop_request_reply(
        &mut client,
        &BackendHostRequest::Initialize {
            id: "init-1".into(),
            payload: BackendHostInitializePayload {
                base_dir: root.to_string_lossy().into_owned(),
                db_path,
                supervisor: SupervisorInitConfig {
                    app_version: "2.0.0-test".into(),
                    is_dev: true,
                    supervisor_path: root.join("supervisor.cjs").to_string_lossy().into_owned(),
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

    // DB RPCs through desktop IPC.
    desktop_request_reply(
        &mut client,
        &BackendHostRequest::CallDatabase {
            id: "db-1".into(),
            call: BackendDatabaseCall {
                name: "dbUpsertProject".into(),
                payload: json!({
                    "id": "p-cutover",
                    "name": "Cutover Repo",
                    "location": { "kind": "posix", "path": root.to_string_lossy() },
                    "createdAt": "2026-01-01T00:00:00.000Z"
                }),
            },
        },
    )
    .expect("upsert project");

    let projects = desktop_request_reply(
        &mut client,
        &BackendHostRequest::CallDatabase {
            id: "db-2".into(),
            call: BackendDatabaseCall {
                name: "dbGetProjects".into(),
                payload: json!({}),
            },
        },
    )
    .expect("get projects");
    assert_eq!(projects[0]["id"], "p-cutover");

    desktop_request_reply(
        &mut client,
        &BackendHostRequest::CallDatabase {
            id: "db-3".into(),
            call: BackendDatabaseCall {
                name: "dbUpsertThread".into(),
                payload: json!({
                    "id": "t-cutover",
                    "projectId": "p-cutover",
                    "title": "Desktop Thread",
                    "agentKind": "codex",
                    "config": {},
                    "status": "idle",
                    "attention": "none",
                    "createdAt": "2026-01-01T00:00:00.000Z",
                    "updatedAt": "2026-01-01T00:00:00.000Z"
                }),
            },
        },
    )
    .expect("upsert thread");

    let tray = desktop_request_reply(
        &mut client,
        &BackendHostRequest::CallDatabase {
            id: "db-4".into(),
            call: BackendDatabaseCall {
                name: "dbGetTraySnapshot".into(),
                payload: json!({}),
            },
        },
    )
    .expect("tray snapshot");
    assert!(tray.is_object(), "{tray}");

    // Service RPCs: SettingsAuthority & Remote Pairing.
    desktop_request_reply(
        &mut client,
        &BackendHostRequest::CallService {
            id: "svc-1".into(),
            call: BackendServiceCall {
                name: "setSharedSettings".into(),
                payload: json!({ "themeMode": "dark" }),
            },
        },
    )
    .expect("set shared settings");

    let pairing = desktop_request_reply(
        &mut client,
        &BackendHostRequest::CallService {
            id: "svc-2".into(),
            call: BackendServiceCall {
                name: "getRemoteAccessPairing".into(),
                payload: json!({}),
            },
        },
    )
    .expect("get pairing");
    assert_eq!(pairing["status"], "disabled", "{pairing}");

    let enabled_pairing = desktop_request_reply(
        &mut client,
        &BackendHostRequest::CallService {
            id: "svc-2b".into(),
            call: BackendServiceCall {
                name: "setRemoteAccessEnabled".into(),
                payload: json!({ "enabled": true }),
            },
        },
    )
    .expect("enable pairing");
    assert_eq!(enabled_pairing["status"], "ready", "{enabled_pairing}");
    assert!(
        enabled_pairing["httpBaseUrl"].as_str().is_some(),
        "{enabled_pairing}"
    );
    assert!(
        enabled_pairing["localHttpBaseUrl"].as_str().is_some(),
        "{enabled_pairing}"
    );
    assert!(
        enabled_pairing["wsBaseUrl"].as_str().is_some(),
        "{enabled_pairing}"
    );
    assert!(
        enabled_pairing["pairingUrl"]
            .as_str()
            .is_some_and(|u| u.contains("#token=")),
        "{enabled_pairing}"
    );
    assert!(
        enabled_pairing["pairingExpiresAt"].as_str().is_some(),
        "{enabled_pairing}"
    );
    assert!(enabled_pairing["sessions"].is_array(), "{enabled_pairing}");

    let bootstrap = desktop_request_reply(
        &mut client,
        &BackendHostRequest::CallService {
            id: "svc-3".into(),
            call: BackendServiceCall {
                name: "getManagedLoopbackBootstrap".into(),
                payload: json!({ "browserExtension": false }),
            },
        },
    )
    .expect("get bootstrap");
    let endpoint = bootstrap["endpoint"].as_str().expect("bootstrap endpoint");
    let pairing_url = bootstrap["pairingUrl"]
        .as_str()
        .expect("bootstrap pairingUrl");
    assert!(
        endpoint.starts_with("http://127.0.0.1:") && endpoint.ends_with('/'),
        "{bootstrap}"
    );
    assert!(
        pairing_url.starts_with(endpoint) && pairing_url.contains("#token="),
        "{bootstrap}"
    );

    // Dispose triggers clean exit and releases owner lease + data fence.
    desktop_request_reply(
        &mut client,
        &BackendHostRequest::Dispose {
            id: "dispose-1".into(),
        },
    )
    .expect("dispose");
    client.close();
    proc1.shutdown();

    // Verify untrusted agent callers remain forbidden from modifying `privacy`.
    let authority = SettingsAuthority::open(&root).expect("open authority after shutdown");
    let err = authority
        .update_full(
            json!({ "privacy": { "telemetryEnabled": true } })
                .as_object()
                .expect("obj")
                .clone(),
            None,
            false,
        )
        .expect_err("privacy write blocked");
    assert_eq!(err.http_status(), 403);
    drop(authority);

    // Restart cleanly on the same root and verify persistence survived!
    let proc2 = spawn_desktop_ipc(&root);
    let ipc2 = &proc2.ready["desktopIpc"];
    let ipc2_addr: SocketAddr = format!(
        "{}:{}",
        ipc2["host"].as_str().expect("ipc host"),
        ipc2["port"].as_u64().expect("ipc port")
    )
    .parse()
    .expect("parse ipc2");
    let tok2 = ipc2["token"].as_str().expect("tok2").to_owned();
    let mut client2 = DesktopIpcClient::connect_tcp(ipc2_addr, "host", "supervisor", Some(&tok2))
        .expect("connect desktop ipc 2");

    let projects_after = desktop_request_reply(
        &mut client2,
        &BackendHostRequest::CallDatabase {
            id: "db-after".into(),
            call: BackendDatabaseCall {
                name: "dbGetProjects".into(),
                payload: json!({}),
            },
        },
    )
    .expect("get projects after restart");
    assert_eq!(projects_after[0]["id"], "p-cutover");

    let settings_after = desktop_request_reply(
        &mut client2,
        &BackendHostRequest::CallService {
            id: "svc-after".into(),
            call: BackendServiceCall {
                name: "getSharedSettings".into(),
                payload: json!({}),
            },
        },
    )
    .expect("get settings after restart");
    assert_eq!(settings_after["themeMode"], "dark");

    desktop_request_reply(
        &mut client2,
        &BackendHostRequest::Dispose {
            id: "dispose-2".into(),
        },
    )
    .expect("dispose 2");
    client2.close();
    proc2.shutdown();
}

#[test]
fn standalone_v3_two_client_ws_and_n_minus_1_upgrade() {
    let fixture_db = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../tests/fixtures/released-1.8.2/state.sqlite");
    assert!(
        fixture_db.is_file(),
        "expected N-1 schema-42 fixture at {}",
        fixture_db.display()
    );

    let tmp = tempfile::tempdir().expect("tempdir");
    let root = tmp.path().join("n-minus-1-root");
    std::fs::create_dir_all(&root).expect("mkdir");
    std::fs::copy(&fixture_db, root.join("state.sqlite")).expect("copy N-1 db");

    let running = spawn_serve(&root, &["--exit-on-stdin-eof", "--mint-pairing-token"]);
    let port = running.ready["port"].as_u64().expect("port");
    assert_eq!(
        running.ready["schemaVersion"],
        poracode_hostdb_writer::migrations::LATEST_SCHEMA_VERSION,
        "N-1 database must migrate to latest schema"
    );

    let addr = format!("127.0.0.1:{port}");
    let pairing = running.ready["pairingToken"]
        .as_str()
        .expect("pairing")
        .to_owned();

    let (ex_status, ex_body) = http_req(
        &addr,
        "POST",
        "/oauth/token",
        None,
        &[],
        Some(json!({ "grantType": "pairing-token", "credential": pairing })),
    );
    assert_eq!(ex_status, 200, "{ex_body}");
    let access = ex_body["accessToken"].as_str().expect("access").to_owned();

    // Remote-v3 bounded snapshot & host-describe routes.
    let (snap_status, snap_body) = http_req(
        &addr,
        "GET",
        "/api/snapshot?reads=bounded-v1",
        Some(&access),
        &[("x-poracode-protocol-version", "17")],
        None,
    );
    assert_eq!(snap_status, 200, "{snap_body}");
    assert!(snap_body["projects"].is_array(), "{snap_body}");

    let (desc_status, desc_body) = http_req(
        &addr,
        "GET",
        "/api/host/describe",
        Some(&access),
        &[("x-poracode-protocol-version", "17")],
        None,
    );
    assert_eq!(desc_status, 200, "{desc_body}");
    assert!(desc_body["capabilities"].is_object(), "{desc_body}");
    assert!(desc_body.get("ownerGeneration").is_none(), "{desc_body}");

    let (wk_status, wk_body) = http_req(
        &addr,
        "GET",
        "/.well-known/poracode/environment",
        None,
        &[],
        None,
    );
    assert_eq!(wk_status, 200, "{wk_body}");
    assert_eq!(wk_body["protocolVersion"], 17, "{wk_body}");

    // Two concurrent WS clients subscribe, receive live mutation, and reconnect replays missed events.
    let (_, t1_body) = http_req(
        &addr,
        "POST",
        "/api/auth/websocket-ticket",
        Some(&access),
        &[],
        None,
    );
    let ticket1 = t1_body["ticket"].as_str().expect("t1").to_owned();
    let (_, t2_body) = http_req(
        &addr,
        "POST",
        "/api/auth/websocket-ticket",
        Some(&access),
        &[],
        None,
    );
    let ticket2 = t2_body["ticket"].as_str().expect("t2").to_owned();

    let mut ws1 = ws_connect(&addr, &format!("/ws?ticket={ticket1}"));
    let mut ws2 = ws_connect(&addr, &format!("/ws?ticket={ticket2}"));
    let ready1 = ws1.read_json_event_until(|m| m["type"] == "ready");
    let _ready2 = ws2.read_json_event_until(|m| m["type"] == "ready");
    let seq_before = ready1["seq"].as_u64().expect("seq");
    let epoch = ready1["epoch"].as_str().expect("epoch").to_owned();

    let (put_status, put_body) = http_req(
        &addr,
        "PUT",
        "/api/settings",
        Some(&access),
        &[],
        Some(json!({ "patch": { "locale": "en" } })),
    );
    assert_eq!(put_status, 200, "{put_body}");

    let ev1 = ws1.read_json_event_until(|m| m["type"] == "event");
    let ev2 = ws2.read_json_event_until(|m| m["type"] == "event");
    assert_eq!(ev1["event"]["type"], "settings-updated");
    assert_eq!(ev2["event"]["type"], "settings-updated");

    // Reconnect client with `afterSeq` + `epoch` and verify missed event replay.
    let (_, t3_body) = http_req(
        &addr,
        "POST",
        "/api/auth/websocket-ticket",
        Some(&access),
        &[],
        None,
    );
    let ticket3 = t3_body["ticket"].as_str().expect("t3").to_owned();
    let mut ws3 = ws_connect(
        &addr,
        &format!("/ws?ticket={ticket3}&afterSeq={seq_before}&epoch={epoch}"),
    );
    let _ready3 = ws3.read_json_event_until(|m| m["type"] == "ready");
    let replayed = ws3.read_json_event_until(|m| m["type"] == "event");
    assert_eq!(replayed["event"]["type"], "settings-updated");

    running.shutdown();
}

#[test]
fn delegated_owner_desktop_ipc_acquires_fence_and_preserves_generation() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("profile.host-v1");
    let outer_fence = dir.path().join("profile.host-data.sqlite");
    let delegated_gen = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";

    let output = Command::new(env!("CARGO_BIN_EXE_poracode-hostd"))
        .args(["--desktop-ipc", "--delegated-owner", "--root"])
        .arg(&root)
        .arg("--exit-on-stdin-eof")
        .output()
        .expect("launch delegated host");
    assert!(!output.status.success());
    assert!(String::from_utf8_lossy(&output.stderr).contains("missing host root manifest"));
    assert!(!root.join("state.sqlite").exists());

    // Acquire delegated custody twice should refuse while first holds the fence.
    let c1 = poracode_hostd::ownership::DelegatedCustody::acquire(
        &root,
        Some(&outer_fence),
        Some(delegated_gen),
    )
    .expect("first delegated acquire succeeds");
    assert_eq!(c1.generation(), delegated_gen);
    let collision = poracode_hostd::ownership::DelegatedCustody::acquire(
        &root,
        Some(&outer_fence),
        Some(delegated_gen),
    );
    assert!(
        collision.is_err(),
        "concurrent delegated fence must be refused"
    );
    drop(c1);

    // After release, re-acquire succeeds and advances fencing epoch.
    let mut c2 = poracode_hostd::ownership::DelegatedCustody::acquire(
        &root,
        Some(&outer_fence),
        Some(delegated_gen),
    )
    .expect("re-acquire after release succeeds");
    assert!(c2.custody().fencing_epoch().0 >= 2);
    c2.release();
}

#[test]
fn n_minus_1_full_profile_transitions_to_rust_hostd_without_data_loss() {
    use sha2::{Digest, Sha256};

    let tmp = tempfile::tempdir().expect("tempdir");
    let root = tmp.path().join("n-minus-1-full.host-v1");
    std::fs::create_dir_all(&root).expect("mkdir root");

    // 0. Pre-versioned legacy settings.json (without $poracodeSettingsVersion) loads cleanly.
    let preversioned_dir = tmp.path().join("preversioned");
    std::fs::create_dir_all(&preversioned_dir).expect("mkdir preversioned");
    std::fs::write(
        preversioned_dir.join("settings.json"),
        serde_json::to_string_pretty(&json!({
            "themeMode": "dark",
            "workspaces": [
                { "id": "ws-work", "name": "Work", "createdAt": "2026-07-27T17:59:45.050Z", "icon": "briefcase" }
            ],
            "crossagentSelectionUsage": [
                { "agentKind": "codex", "modelId": "gpt-5", "effort": "high", "fast": false, "count": 4, "lastUsedAt": 1700000000 }
            ]
        }))
        .expect("serialize preversioned"),
    )
    .expect("write preversioned");
    let preversioned_auth =
        SettingsAuthority::open(&preversioned_dir).expect("open preversioned settings");
    let preversioned_snap = preversioned_auth.read_full().expect("read preversioned");
    assert_eq!(preversioned_snap.settings["themeMode"], "dark");
    assert_eq!(preversioned_snap.settings["workspaces"][0]["id"], "ws-work");

    // 1. Seed a full N-1 profile: state.sqlite + $poracodeSettingsVersion:4 settings.json +
    //    paired remote-access-auth.json + remote-access-identity.json + companion state files.
    let conn = poracode_hostdb_writer::migrations::open_and_migrate(&root.join("state.sqlite"))
        .expect("open_and_migrate");
    let loc_kind = if cfg!(windows) { "windows" } else { "posix" };
    for (idx, (pid, name, ws_id, disabled)) in [
        ("proj-work-1", "Pora.code", Some("ws-work"), false),
        ("proj-side-1", "SideApp", Some("ws-side"), false),
        ("proj-unassigned", "SoloRepo", None, false),
        ("__lightcode_home__", "Home", None, true),
    ]
    .into_iter()
    .enumerate()
    {
        let sort_order = if pid == "__lightcode_home__" {
            i64::from(i32::MAX)
        } else {
            idx as i64
        };
        let mut project = json!({
            "id": pid,
            "name": name,
            "location": { "kind": loc_kind, "path": root.join(pid).to_string_lossy() },
            "disabled": disabled,
            "createdAt": "2026-07-27T17:59:45.050Z",
        });
        if let Some(ws) = ws_id {
            project["workspaceId"] = json!(ws);
        }
        poracode_hostdb_writer::writer::execute_op(
            &conn,
            "upsert_project",
            &json!({ "project": project, "sortOrder": sort_order }),
        )
        .expect("upsert_project");
    }
    for (idx, (tid, pid, title)) in [
        ("th-work-1", "proj-work-1", "Rust hostd cutover"),
        ("th-side-1", "proj-side-1", "Mobile sync"),
    ]
    .into_iter()
    .enumerate()
    {
        poracode_hostdb_writer::writer::execute_op(
            &conn,
            "upsert_thread",
            &json!({
                "thread": {
                    "id": tid,
                    "projectId": pid,
                    "title": title,
                    "agentKind": "codex",
                    "config": { "model": "gpt-5" },
                    "status": "idle",
                    "attention": "none",
                    "createdAt": "2026-08-01T10:00:00.000Z",
                    "updatedAt": "2026-08-01T10:05:00.000Z",
                },
                "sortOrder": idx as i64,
            }),
        )
        .expect("upsert_thread");
    }
    conn.execute(
        "INSERT INTO thread_runtime_items (thread_id, item_id, position, type, state, payload)
         VALUES (?1, ?2, 0, 'assistant', 'completed', ?3)",
        rusqlite::params![
            "th-work-1",
            "item-1",
            r#"{"text":"preserved assistant message"}"#
        ],
    )
    .expect("insert runtime item");
    conn.execute(
        "INSERT INTO thread_terminal_scrollback (thread_id, transcript, output_length)
         VALUES (?1, ?2, ?3)",
        rusqlite::params!["th-work-1", "preserved pty transcript\n", 25],
    )
    .expect("insert scrollback");
    conn.execute(
        "INSERT INTO project_notes (project_id, doc, todos, updated_at, revision)
         VALUES (?1, ?2, ?3, ?4, ?5)",
        rusqlite::params![
            "proj-work-1",
            r#"{"markdown":"release notes"}"#,
            r#"[{"id":"todo-1","text":"ship","done":true}]"#,
            "2026-08-01T10:05:00.000Z",
            "rev-1"
        ],
    )
    .expect("insert notes");
    conn.execute(
        "INSERT OR REPLACE INTO app_state (key, value) VALUES (?1, ?2)",
        rusqlite::params![
            "view",
            r#"{"kind":"draft","projectId":"__lightcode_home__"}"#
        ],
    )
    .expect("insert view state");
    poracode_hostdb_writer::migrations::clean_shutdown(&conn);
    drop(conn);

    std::fs::write(
        root.join("settings.json"),
        serde_json::to_string_pretty(&json!({
            "$poracodeSettingsVersion": 4,
            "themeMode": "dark",
            "themePreset": "midnight",
            "workspaces": [
                { "id": "ws-work", "name": "Work", "createdAt": "2026-07-27T17:59:45.050Z", "icon": "briefcase" },
                { "id": "ws-side", "name": "Side Hustle", "createdAt": "2026-07-27T17:59:45.050Z", "icon": "rocket" }
            ],
            "mcpServers": [
                { "id": "mcp-1", "name": "Local Docs", "enabled": true, "transport": { "kind": "stdio", "command": "docs" } }
            ],
            "crossagentRoutingOverrides": [
                { "tags": ["backend", "review"], "agentKind": "claude", "modelId": "sonnet", "updatedAt": 1 }
            ],
            "crossagentSelectionUsage": [
                { "agentKind": "codex", "modelId": "gpt-5", "effort": "high", "fast": false, "tags": ["backend"], "count": 9, "lastUsedAt": 1700000123 }
            ],
            "privacy": { "productAnalytics": true, "crashReports": true, "nativeCrashDumps": false, "consentDecided": true },
            "customThemes": [{ "id": "custom-1", "name": "Slate" }],
            "futureCompatField": { "preserved": true }
        }))
        .expect("serialize N-1 settings"),
    )
    .expect("write N-1 settings");

    let expected_desktop_id = "deskid-n-minus-1-preserved-0001";
    std::fs::write(
        root.join("remote-access-identity.json"),
        serde_json::to_string_pretty(&json!({
            "desktopId": expected_desktop_id,
            "label": "Workstation N-1"
        }))
        .expect("serialize identity"),
    )
    .expect("write identity");

    let existing_bearer = "lc_access_preserved_n_minus_1_token_0123456789abcdef";
    let bearer_hash: String = Sha256::digest(existing_bearer.as_bytes())
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();
    std::fs::write(
        root.join("remote-access-auth.json"),
        serde_json::to_string_pretty(&json!({
            "accessSessions": [
                {
                    "id": "sess-n-minus-1",
                    "tokenHash": bearer_hash,
                    "scopes": ["session:read", "session:operate", "projects:manage", "terminal:read", "terminal:operate"],
                    "client": { "clientLabel": "Poracode desktop", "deviceType": "desktop" },
                    "issuedAtMs": 1700000000000u64,
                    "expiresAtMs": 4102444800000u64
                }
            ],
            "revokedTokenHashes": [],
            "rotatedRefreshHashes": []
        }))
        .expect("serialize auth"),
    )
    .expect("write auth");

    std::fs::write(
        root.join("remote-access-port.json"),
        r#"{"version":1,"ports":{"127.0.0.1":0}}"#,
    )
    .expect("write port file");
    std::fs::write(
        root.join("push-registrations.json"),
        r#"{"formatVersion":2,"registrations":[]}"#,
    )
    .expect("write push registrations");
    std::fs::write(root.join("mcp-oauth.json"), r#"{"version":1,"servers":{}}"#)
        .expect("write mcp-oauth");
    std::fs::write(
        root.join("host-root.json"),
        serde_json::to_string_pretty(&json!({
            "layoutVersion": 1,
            "profileNamespace": tmp.path().join("n-minus-1-full").to_string_lossy(),
            "dataRoot": root.to_string_lossy(),
            "createdAt": "2026-07-27T17:59:45.050Z",
            "source": { "kind": "empty", "activation": "ready" }
        }))
        .expect("serialize host-root"),
    )
    .expect("write host-root");

    // 2. First Rust hostd standalone boot: verify existing N-1 token, packaged Electron `Origin: file://`,
    //    and all projects/workspaces/threads/identity survive intact.
    for boot in ["first", "restart"] {
        let running = spawn_serve(&root, &["--exit-on-stdin-eof"]);
        let port = running.ready["port"].as_u64().expect("port");
        let addr = format!("127.0.0.1:{port}");

        let (env_status, env_body) = http_req(
            &addr,
            "GET",
            "/.well-known/poracode/environment",
            None,
            &[("origin", "file://")],
            None,
        );
        assert_eq!(env_status, 200, "{boot} env: {env_body}");
        assert_eq!(env_body["desktopId"], expected_desktop_id, "{boot}");

        let (snap_status, snap_body) = http_req(
            &addr,
            "GET",
            "/api/snapshot?reads=bounded-v1",
            Some(existing_bearer),
            &[("x-poracode-protocol-version", "17"), ("origin", "file://")],
            None,
        );
        assert_eq!(snap_status, 200, "{boot} snapshot: {snap_body}");
        let snap_projects = snap_body["projects"].as_array().expect("snapshot projects");
        assert_eq!(snap_projects.len(), 4, "{boot}: {snap_projects:?}");
        assert!(
            snap_projects
                .iter()
                .any(|p| p["id"] == "proj-work-1" && p["workspaceId"] == "ws-work"),
            "{boot}: {snap_projects:?}"
        );
        assert!(
            snap_projects
                .iter()
                .any(|p| p["id"] == "proj-side-1" && p["workspaceId"] == "ws-side"),
            "{boot}: {snap_projects:?}"
        );
        assert!(
            snap_projects.iter().any(|p| p["id"] == "proj-unassigned"),
            "{boot}: {snap_projects:?}"
        );
        let snap_threads = snap_body["threads"].as_array().expect("snapshot threads");
        assert_eq!(snap_threads.len(), 2, "{boot}: {snap_threads:?}");

        let (proj_status, proj_body) = http_req(
            &addr,
            "GET",
            "/api/projects?reads=bounded-v1",
            Some(existing_bearer),
            &[("x-poracode-protocol-version", "17"), ("origin", "file://")],
            None,
        );
        assert_eq!(proj_status, 200, "{boot} projects: {proj_body}");
        assert_eq!(
            proj_body["projects"].as_array().map(Vec::len),
            Some(4),
            "{boot}: {proj_body}"
        );

        let (hist_status, hist_body) = http_req(
            &addr,
            "GET",
            "/api/threads/th-work-1/history",
            Some(existing_bearer),
            &[("x-poracode-protocol-version", "17"), ("origin", "file://")],
            None,
        );
        assert_eq!(hist_status, 200, "{boot} history: {hist_body}");
        assert_eq!(
            hist_body["runtimeItems"].as_array().map(Vec::len),
            Some(1),
            "{boot}: {hist_body}"
        );
        assert_eq!(
            hist_body["terminalScrollback"], "preserved pty transcript\n",
            "{boot}: {hist_body}"
        );

        let (notes_status, notes_body) = http_req(
            &addr,
            "GET",
            "/api/projects/proj-work-1/notes",
            Some(existing_bearer),
            &[("x-poracode-protocol-version", "17"), ("origin", "file://")],
            None,
        );
        assert_eq!(notes_status, 200, "{boot} notes: {notes_body}");
        assert_eq!(
            notes_body["notes"]["todos"][0]["id"], "todo-1",
            "{boot}: {notes_body}"
        );

        running.shutdown();
    }

    // 3. Verify desktop-ipc boot on the same N-1 profile root preserves settings, unknown fields,
    //    projects, and threads without loss.
    let proc_desktop = spawn_desktop_ipc(&root);
    let ipc_info = &proc_desktop.ready["desktopIpc"];
    let ipc_addr: SocketAddr = format!(
        "{}:{}",
        ipc_info["host"].as_str().expect("ipc host"),
        ipc_info["port"].as_u64().expect("ipc port")
    )
    .parse()
    .expect("parse ipc addr");
    let token = ipc_info["token"].as_str().expect("ipc token").to_owned();
    let mut client = DesktopIpcClient::connect_tcp(ipc_addr, "host", "supervisor", Some(&token))
        .expect("connect");

    let init_res = desktop_request_reply(
        &mut client,
        &BackendHostRequest::Initialize {
            id: "init-n1".into(),
            payload: BackendHostInitializePayload {
                base_dir: root.to_string_lossy().into_owned(),
                db_path: root.join("state.sqlite").to_string_lossy().into_owned(),
                supervisor: SupervisorInitConfig {
                    app_version: "2.0.0-test".into(),
                    is_dev: false,
                    supervisor_path: root.join("supervisor.cjs").to_string_lossy().into_owned(),
                    wsl_helpers_dir: root.join("wsl").to_string_lossy().into_owned(),
                    bundled_skills_dir: None,
                    bundled_plugins_dir: None,
                    secret_storage_key: "BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc=".into(),
                    prefer_ui_responsiveness: Some(true),
                },
                desktop: Some(DesktopInitConfig {
                    channel: "nightly".into(),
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
    .expect("initialize N-1 profile");
    assert!(init_res.is_null());

    let shared_settings = desktop_request_reply(
        &mut client,
        &BackendHostRequest::CallService {
            id: "svc-settings-n1".into(),
            call: BackendServiceCall {
                name: "getSharedSettings".into(),
                payload: json!({}),
            },
        },
    )
    .expect("getSharedSettings");
    assert_eq!(
        shared_settings["workspaces"].as_array().map(Vec::len),
        Some(2)
    );
    assert_eq!(
        shared_settings["mcpServers"].as_array().map(Vec::len),
        Some(1)
    );
    assert_eq!(
        shared_settings["crossagentRoutingOverrides"]
            .as_array()
            .map(Vec::len),
        Some(1)
    );
    assert_eq!(
        shared_settings["crossagentSelectionUsage"]
            .as_array()
            .map(Vec::len),
        Some(1)
    );
    assert_eq!(shared_settings["privacy"]["productAnalytics"], true);
    assert_eq!(shared_settings["customThemes"][0]["id"], "custom-1");
    assert_eq!(shared_settings["futureCompatField"]["preserved"], true);

    let desktop_projects = desktop_request_reply(
        &mut client,
        &BackendHostRequest::CallDatabase {
            id: "db-projects-n1".into(),
            call: BackendDatabaseCall {
                name: "dbGetProjects".into(),
                payload: json!({}),
            },
        },
    )
    .expect("dbGetProjects");
    assert_eq!(desktop_projects.as_array().map(Vec::len), Some(4));

    let desktop_threads = desktop_request_reply(
        &mut client,
        &BackendHostRequest::CallDatabase {
            id: "db-threads-n1".into(),
            call: BackendDatabaseCall {
                name: "dbGetThreads".into(),
                payload: json!({}),
            },
        },
    )
    .expect("dbGetThreads");
    assert_eq!(desktop_threads.as_array().map(Vec::len), Some(2));

    desktop_request_reply(
        &mut client,
        &BackendHostRequest::Dispose {
            id: "dispose-n1".into(),
        },
    )
    .expect("dispose");
    client.close();
    proc_desktop.shutdown();
}

#[test]
fn a_used_pairing_code_is_replaced_and_refreshing_retires_the_shown_one() {
    let root = tempfile::tempdir().expect("tempdir");
    std::fs::write(
        root.path().join("settings.json"),
        br#"{"remoteAccessEnabled":true}"#,
    )
    .expect("enable remote access");
    let host = spawn_desktop_ipc(root.path());
    let ipc = &host.ready["desktopIpc"];
    let addr = SocketAddr::from((
        [127, 0, 0, 1],
        u16::try_from(ipc["port"].as_u64().expect("IPC port")).expect("valid port"),
    ));
    let mut client = DesktopIpcClient::connect_tcp(
        addr,
        "host",
        "supervisor",
        Some(ipc["token"].as_str().expect("IPC token")),
    )
    .expect("connect");
    let mut call = |id: &str, name: &str| {
        desktop_request_reply(
            &mut client,
            &BackendHostRequest::CallService {
                id: id.into(),
                call: BackendServiceCall {
                    name: name.into(),
                    payload: json!({}),
                },
            },
        )
        .expect("service call")
    };
    let credential = |info: &Value| {
        info["pairingUrl"]
            .as_str()
            .expect("pairing URL")
            .rsplit_once("token=")
            .expect("token")
            .1
            .to_owned()
    };
    let shown = call("1", "getRemoteAccessPairing");
    let local = format!("127.0.0.1:{}", host.ready["port"]);
    let exchange = |credential: &str| {
        let body = json!({"grantType": "pairing-token", "credential": credential});
        http_req(&local, "POST", "/oauth/token", None, &[], Some(body)).0
    };

    assert_eq!(exchange(&credential(&shown)), 200);
    let next = call("2", "getRemoteAccessPairing");
    assert_ne!(credential(&next), credential(&shown));
    assert_eq!(next["sessions"].as_array().map(Vec::len), Some(1));

    let refreshed = call("3", "refreshRemoteAccessPairing");
    assert_ne!(exchange(&credential(&next)), 200);
    assert_eq!(exchange(&credential(&refreshed)), 200);

    client.close();
    host.shutdown();
}
