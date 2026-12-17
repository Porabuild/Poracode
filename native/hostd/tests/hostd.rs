#![allow(clippy::expect_used)]
use serde_json::{Value, json};
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream, UdpSocket};
use std::path::Path;
use std::process::{Child, ChildStdin, Command, Output, Stdio};
use std::sync::mpsc;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

fn platform_name() -> &'static str {
    match std::env::consts::OS {
        "macos" => "darwin",
        "windows" => "win32",
        other => other,
    }
}

fn arch_name() -> &'static str {
    match std::env::consts::ARCH {
        "x86_64" => "x64",
        "aarch64" => "arm64",
        other => other,
    }
}

fn line_reader<R: std::io::Read + Send + 'static>(reader: R) -> mpsc::Receiver<String> {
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

struct RunningHostd {
    child: Child,
    stdin: Option<ChildStdin>,
    ready: Value,
    port: u16,
}

const FRAMED_IPC_LIMIT: poracode_framing::FrameLimit =
    poracode_framing::FrameLimit::new(16 * 1024 * 1024);

fn write_framed_json(stream: &mut TcpStream, value: &Value) {
    let payload = serde_json::to_vec(value).expect("framed JSON");
    let frame = poracode_framing::encode_json_frame(FRAMED_IPC_LIMIT, &payload)
        .expect("encode framed JSON");
    stream.write_all(&frame).expect("write framed JSON");
    stream.flush().expect("flush framed JSON");
}

#[allow(clippy::panic)]
fn read_framed_json(stream: &mut TcpStream, decoder: &mut poracode_framing::FrameDecoder) -> Value {
    loop {
        if let Some(frame) = decoder.next().expect("decode framed JSON") {
            match frame {
                poracode_framing::Frame::Json(payload) => {
                    return serde_json::from_slice(payload).expect("framed JSON payload");
                }
                poracode_framing::Frame::PtyOutput(_) => panic!("unexpected PTY frame"),
            }
        }
        let mut buffer = [0u8; 4096];
        let count = stream.read(&mut buffer).expect("read framed JSON");
        assert!(count > 0, "framed IPC channel closed early");
        decoder.push(&buffer[..count]);
    }
}

fn spawn_hostd(root: &Path, extra: &[&str]) -> RunningHostd {
    spawn_hostd_with_env(root, extra, &[])
}

fn spawn_hostd_with_env(root: &Path, extra: &[&str], env: &[(&str, &str)]) -> RunningHostd {
    let mut child = Command::new(env!("CARGO_BIN_EXE_poracode-hostd"))
        .arg("--serve")
        .arg("--root")
        .arg(root)
        .args(extra)
        .envs(env.iter().copied())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn hostd");
    let stdin = child.stdin.take();
    let stdout = child.stdout.take().expect("hostd stdout");
    let ready_line = line_reader(stdout)
        .recv_timeout(Duration::from_secs(45))
        .expect("ready line");
    let ready: Value = serde_json::from_str(&ready_line).expect("ready JSON");
    assert_eq!(ready["type"], "ready", "{ready}");
    let port = ready["port"].as_u64().expect("ready port");
    RunningHostd {
        child,
        stdin,
        ready,
        port: u16::try_from(port).expect("ready port fits u16"),
    }
}

fn wait_success(child: &mut Child) {
    let deadline = Instant::now() + Duration::from_secs(15);
    loop {
        match child.try_wait().expect("try_wait") {
            Some(status) => {
                assert!(status.success(), "hostd exited {status}");
                return;
            }
            None => {
                assert!(Instant::now() < deadline, "hostd did not exit in time");
                std::thread::sleep(Duration::from_millis(20));
            }
        }
    }
}

fn stop_on_stdin_eof(mut running: RunningHostd) {
    drop(running.stdin.take());
    wait_success(&mut running.child);
}

fn http_get(addr: &str, path: &str) -> (u16, Value) {
    let target: std::net::SocketAddr = addr.parse().expect("http target addr");
    let mut stream =
        TcpStream::connect_timeout(&target, Duration::from_secs(10)).expect("connect hostd http");
    stream
        .set_read_timeout(Some(Duration::from_secs(10)))
        .expect("read timeout");
    write!(
        stream,
        "GET {path} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n"
    )
    .expect("write request");
    let mut raw = String::new();
    stream.read_to_string(&mut raw).expect("read response");
    let status_line = raw.lines().next().expect("status line");
    let status: u16 = status_line
        .split_whitespace()
        .nth(1)
        .expect("status code")
        .parse()
        .expect("status code number");
    let body = raw
        .split("\r\n\r\n")
        .nth(1)
        .expect("response body")
        .to_owned();
    let parsed: Value = serde_json::from_str(&body).expect("response JSON");
    (status, parsed)
}

fn run_to_exit(args: &[&str]) -> Output {
    Command::new(env!("CARGO_BIN_EXE_poracode-hostd"))
        .args(args)
        .stdin(Stdio::null())
        .output()
        .expect("run hostd to exit")
}

#[test]
fn hello_reports_exact_contract() {
    let output = Command::new(env!("CARGO_BIN_EXE_poracode-hostd"))
        .arg("--hello")
        .stdin(Stdio::null())
        .output()
        .expect("run --hello");
    assert!(output.status.success(), "{}", output.status);
    let text = String::from_utf8(output.stdout).expect("hello utf8");
    let parsed: Value = serde_json::from_str(text.trim()).expect("hello JSON");
    assert_eq!(
        parsed,
        json!({
            "helper": "poracode-hostd",
            "helperVersion": env!("CARGO_PKG_VERSION"),
            "protocolVersion": 1,
            "remoteProtocolVersion": poracode_hostd::REMOTE_PROTOCOL_VERSION,
            "platform": platform_name(),
            "arch": arch_name(),
            "capabilities": [
                "owner-lease-v1",
                "data-fence-v1",
                "http-ops-v1",
                "helper-supervisor-v1",
                "embedded-hostdb-v1",
                "remote-http-v1",
                "remote-ws-v1",
                "static-web-v1",
                "remote-env-v1",
                "managed-stdio-v2",
                "remote-ws-replay-v1",
                "ssh-transport-v1",
                "provider-registry-v1",
                "supervisor-requests-v1",
                "forge-http-v1",
                "pr-watch-v1",
                "push-gateway-v1",
                "device-hub-v1",
                "windows-setup-v1",
                "runtime-download-v1",
                "device-preview-v1",
                "usage-http-v1",
                "acp-rpc-v1",
                "dev-servers-v1",
                "image-preview-store-v1",
                "muse-rpc-v1",
                "mdns-v1",
                "pi-rpc-v1",
                "plugin-artwork-v1",
                "image-variant-store-v1",
                "child-media-v1",
                "local-image-v1",
                "plugin-digest-v1",
                "loopback-proxy-v1",
                "wsl-staging-v1",
                "remote-http-bridge-v1",
                "local-image-thumb-v1",
                "ssh-environment-v1"
            ],
        })
    );
}

/// An authenticated (or not yet authenticated) framed IPC test client.
struct FramedClient {
    stream: TcpStream,
    decoder: poracode_framing::FrameDecoder,
}

impl FramedClient {
    /// Connect and consume the host's hello (which never carries a token).
    fn connect(running: &RunningHostd) -> Self {
        let framed = &running.ready["framedIpc"];
        assert_eq!(framed["transport"], json!("tcp"), "{framed}");
        assert_eq!(framed["host"], json!("127.0.0.1"), "{framed}");
        let port = framed["port"].as_u64().expect("framed IPC port");
        let target: std::net::SocketAddr = format!("127.0.0.1:{port}")
            .parse()
            .expect("framed IPC target");
        let stream = TcpStream::connect_timeout(&target, Duration::from_secs(10))
            .expect("connect framed IPC");
        stream
            .set_read_timeout(Some(Duration::from_secs(10)))
            .expect("framed IPC read timeout");
        let mut client = Self {
            stream,
            decoder: poracode_framing::FrameDecoder::new(FRAMED_IPC_LIMIT),
        };
        let hello = client.read_json();
        assert_eq!(hello["kind"], json!("hello"), "{hello}");
        assert_eq!(hello["protocolVersion"], json!(1), "{hello}");
        assert_eq!(hello["role"], json!("host"), "{hello}");
        assert!(hello.get("token").is_none(), "{hello}");
        client
    }

    fn authenticate(&mut self, token: Option<&str>) {
        let mut hello = json!({"kind": "hello", "protocolVersion": 1, "role": "supervisor"});
        if let Some(token) = token {
            hello["token"] = json!(token);
        }
        self.write_json(&hello);
    }

    fn read_json(&mut self) -> Value {
        read_framed_json(&mut self.stream, &mut self.decoder)
    }

    fn write_json(&mut self, value: &Value) {
        write_framed_json(&mut self.stream, value);
    }

    fn request(&mut self, id: Value, operation: &str, payload: Value) -> Value {
        self.write_json(&json!({"id": id, "operation": operation, "payload": payload}));
        self.read_json()
    }

    fn expect_closed(&mut self, label: &str) {
        let mut buffer = [0u8; 32];
        match self.stream.read(&mut buffer) {
            Ok(count) => assert!(
                count == 0,
                "{label}: server sent {count} bytes before closing"
            ),
            Err(error) => assert!(
                matches!(
                    error.kind(),
                    std::io::ErrorKind::ConnectionReset | std::io::ErrorKind::BrokenPipe
                ),
                "{label}: unexpected read error: {error}"
            ),
        }
    }
}

#[test]
fn framed_ipc_listener_handshakes_and_answers_ping_with_custody_identity() {
    let dir = tempfile::tempdir().expect("tempdir");
    let root = dir.path().join("host-root");
    let running = spawn_hostd(&root, &["--exit-on-stdin-eof", "--framed-ipc"]);

    let custody = &running.ready["custody"];
    let host_root_id = custody["hostRootId"]
        .as_str()
        .expect("ready hostRootId")
        .to_owned();
    let fencing_epoch = custody["fencingEpoch"]
        .as_u64()
        .expect("ready fencingEpoch");
    assert_eq!(host_root_id.len(), 64, "{custody}");
    assert_eq!(fencing_epoch, 1, "{custody}");

    let token = running.ready["framedIpc"]["token"]
        .as_str()
        .expect("auto-generated framed IPC token")
        .to_owned();
    let mut client = FramedClient::connect(&running);
    client.authenticate(Some(&token));
    let pong = client.request(json!(9), "ping", json!({}));
    assert_eq!(pong["ok"], json!(true), "{pong}");
    assert_eq!(pong["id"], json!(9), "{pong}");
    assert_eq!(pong["result"]["pong"], json!(true), "{pong}");
    assert_eq!(pong["result"]["hostRootId"], json!(host_root_id), "{pong}");
    assert_eq!(
        pong["result"]["fencingEpoch"],
        json!(fencing_epoch),
        "{pong}"
    );

    drop(client);
    stop_on_stdin_eof(running);
}

#[test]
fn framed_ipc_rejects_missing_wrong_and_environment_tokens() {
    let dir = tempfile::tempdir().expect("tempdir");
    let root = dir.path().join("host-root");
    let running = spawn_hostd(
        &root,
        &[
            "--exit-on-stdin-eof",
            "--framed-ipc",
            "--framed-ipc-token",
            "configured-session-token",
        ],
    );
    // An explicit token is already known to the supervisor: no echo.
    assert!(
        running.ready["framedIpc"].get("token").is_none(),
        "{}",
        running.ready["framedIpc"]
    );

    for (token, label) in [
        (None, "missing token"),
        (Some("wrong-session-token"), "wrong token"),
    ] {
        let mut client = FramedClient::connect(&running);
        client.authenticate(token);
        client.expect_closed(label);
    }

    let mut client = FramedClient::connect(&running);
    client.authenticate(Some("configured-session-token"));
    let pong = client.request(json!(1), "ping", json!({}));
    assert_eq!(pong["ok"], json!(true), "{pong}");
    assert_eq!(pong["id"], json!(1), "{pong}");
    drop(client);
    stop_on_stdin_eof(running);

    // The environment fallback configures the same requirement.
    let env_root = dir.path().join("env-host-root");
    let env_token = "environment-session-token";
    let running = spawn_hostd_with_env(
        &env_root,
        &["--exit-on-stdin-eof", "--framed-ipc"],
        &[("PORACODE_HOSTD_FRAMED_IPC_TOKEN", env_token)],
    );
    assert!(
        running.ready["framedIpc"].get("token").is_none(),
        "{}",
        running.ready["framedIpc"]
    );
    let mut client = FramedClient::connect(&running);
    client.authenticate(Some("not-the-environment-token"));
    client.expect_closed("wrong env-fallback token");

    let mut client = FramedClient::connect(&running);
    client.authenticate(Some(env_token));
    let pong = client.request(json!(2), "ping", json!({}));
    assert_eq!(pong["ok"], json!(true), "{pong}");
    drop(client);
    stop_on_stdin_eof(running);
}

#[test]
fn framed_ipc_dispatches_db_operations_onto_the_embedded_database() {
    let dir = tempfile::tempdir().expect("tempdir");
    let root = dir.path().join("host-root");
    let running = spawn_hostd(&root, &["--exit-on-stdin-eof", "--framed-ipc"]);

    let token = running.ready["framedIpc"]["token"]
        .as_str()
        .expect("auto-generated framed IPC token")
        .to_owned();
    assert_eq!(token.len(), 64, "{token}");
    assert!(token.chars().all(|ch| ch.is_ascii_hexdigit()), "{token}");

    let mut client = FramedClient::connect(&running);
    client.authenticate(Some(&token));

    // Writer dispatch through `db.op`.
    let created = client.request(
        json!(1),
        "db.op",
        json!({
            "op": "upsert_project",
            "params": {
                "project": {"id": "p-framed", "name": "Framed Project", "location": {"kind": "posix", "path": "/tmp/framed"}, "createdAt": "2026-01-01T00:00:00.000Z"},
                "sortOrder": 0
            }
        }),
    );
    assert_eq!(created["ok"], json!(true), "{created}");
    assert_eq!(created["result"], Value::Null, "{created}");

    // Convenience aliases matching the TypeScript procedure names.
    let projects = client.request(json!(2), "dbGetProjects", json!({}));
    assert_eq!(projects["ok"], json!(true), "{projects}");
    assert!(
        projects["result"]
            .as_array()
            .expect("projects")
            .iter()
            .any(|project| project["id"] == "p-framed" && project["name"] == "Framed Project"),
        "{projects}"
    );

    let set = client.request(
        json!(3),
        "dbSetState",
        json!({"key": "framed-key", "value": "framed-value"}),
    );
    assert_eq!(set["ok"], json!(true), "{set}");

    let state = client.request(json!(4), "dbGetState", json!({"key": "framed-key"}));
    assert_eq!(state["ok"], json!(true), "{state}");
    assert_eq!(state["result"]["key"], json!("framed-key"), "{state}");
    assert_eq!(state["result"]["value"], json!("framed-value"), "{state}");

    let threads = client.request(json!(5), "dbGetThreads", json!({}));
    assert_eq!(threads["result"], json!([]), "{threads}");
    let tray = client.request(json!(6), "dbGetTraySnapshot", json!({}));
    assert_eq!(
        tray["result"]["projects"][0]["id"],
        json!("p-framed"),
        "{tray}"
    );
    let notes = client.request(
        json!(7),
        "dbGetProjectNotes",
        json!({"projectId": "p-framed"}),
    );
    assert_eq!(notes["ok"], json!(true), "{notes}");
    let schedules = client.request(json!(8), "dbGetSchedules", json!({}));
    assert_eq!(schedules["result"], json!([]), "{schedules}");
    let runs = client.request(
        json!(9),
        "dbListScheduleRuns",
        json!({"scheduleId": "missing-schedule"}),
    );
    assert_eq!(runs["result"], json!([]), "{runs}");

    // Generic dispatch covers the reader ops too.
    let generic = client.request(
        json!(10),
        "db.executeOp",
        json!({"op": "read_projects", "params": {}}),
    );
    assert_eq!(generic["ok"], json!(true), "{generic}");
    assert_eq!(generic["result"][0]["id"], json!("p-framed"), "{generic}");

    // Writer failures are error responses, not dropped connections.
    let unknown_op = client.request(
        json!(11),
        "db.op",
        json!({"op": "definitely_not_an_op", "params": {}}),
    );
    assert_eq!(unknown_op["ok"], json!(false), "{unknown_op}");
    assert_eq!(
        unknown_op["error"]["code"],
        json!("unknown-op"),
        "{unknown_op}"
    );
    let unknown_operation = client.request(json!(12), "dbNope", json!({}));
    assert_eq!(unknown_operation["ok"], json!(false), "{unknown_operation}");
    assert_eq!(
        unknown_operation["error"]["code"],
        json!("unsupported_operation"),
        "{unknown_operation}"
    );
    let malformed = client.request(json!(13), "db.op", json!({}));
    assert_eq!(malformed["ok"], json!(false), "{malformed}");
    assert_eq!(
        malformed["error"]["code"],
        json!("invalid_request"),
        "{malformed}"
    );

    // The authenticated connection remains usable after an error response.
    let pong = client.request(json!(14), "ping", json!({}));
    assert_eq!(pong["ok"], json!(true), "{pong}");

    drop(client);
    stop_on_stdin_eof(running);
}

#[test]
fn framed_ipc_supervisor_sessions_project_to_http_with_generation_fencing() {
    let dir = tempfile::tempdir().expect("tempdir");
    let root = dir.path().join("host-root");
    let running = spawn_hostd(
        &root,
        &[
            "--exit-on-stdin-eof",
            "--framed-ipc",
            "--mint-pairing-token",
        ],
    );
    let addr = format!("127.0.0.1:{}", running.port);
    let pairing = running.ready["pairingToken"]
        .as_str()
        .expect("minted pairing token")
        .to_owned();
    let grant = exchange_pairing(&addr, &pairing);
    let access = grant["accessToken"].as_str().expect("access").to_owned();
    let token = running.ready["framedIpc"]["token"]
        .as_str()
        .expect("auto-generated framed IPC token")
        .to_owned();
    let mut client = FramedClient::connect(&running);
    client.authenticate(Some(&token));

    // The registry starts empty and both reads require the bearer.
    let listed = client.request(json!(1), "supervisor.listSessions", json!({}));
    assert_eq!(listed["ok"], json!(true), "{listed}");
    assert_eq!(listed["result"]["sessions"], json!([]), "{listed}");
    let (status, _body) = http_json(&addr, "GET", "/api/v1/supervisor/sessions", None, None);
    assert_eq!(status, 401);

    // The dispatcher serves the default Class 2 and Class 3 lanes.
    let codex = client.request(
        json!(2),
        "supervisor.resolveProvider",
        json!({"providerId": "codex"}),
    );
    assert_eq!(codex["ok"], json!(true), "{codex}");
    assert_eq!(
        codex["result"]["plan"]["class"],
        json!("class2_native"),
        "{codex}"
    );
    assert_eq!(
        codex["result"]["plan"]["lane"],
        json!("codex_json_rpc"),
        "{codex}"
    );
    let claude = client.request(
        json!(3),
        "supervisor.resolveProvider",
        json!({"providerId": "claude:work"}),
    );
    assert_eq!(claude["ok"], json!(true), "{claude}");
    assert_eq!(
        claude["result"]["plan"]["class"],
        json!("class3_node_sidecar"),
        "{claude}"
    );
    assert_eq!(
        claude["result"]["plan"]["lane"],
        json!("node_sidecar"),
        "{claude}"
    );
    assert_eq!(
        claude["result"]["plan"]["instanceId"],
        json!("work"),
        "{claude}"
    );
    let unknown = client.request(
        json!(4),
        "supervisor.resolveProvider",
        json!({"providerId": "not-a-provider"}),
    );
    assert_eq!(unknown["ok"], json!(false), "{unknown}");
    assert_eq!(
        unknown["error"]["code"],
        json!("provider_not_found"),
        "{unknown}"
    );

    let generation = "07".repeat(16);
    let replacement = "09".repeat(16);
    let registered = client.request(
        json!(5),
        "supervisor.registerSession",
        json!({
            "threadId": "thread-e2e",
            "providerId": "claude",
            "instanceId": "work",
            "generation": generation.clone(),
            "startedAtMs": 1_000,
        }),
    );
    assert_eq!(registered["ok"], json!(true), "{registered}");
    assert_eq!(
        registered["result"]["session"]["threadId"],
        json!("thread-e2e"),
        "{registered}"
    );
    assert_eq!(
        registered["result"]["session"]["runtimeLane"],
        json!("node_sidecar"),
        "{registered}"
    );
    assert_eq!(
        registered["result"]["session"]["status"],
        json!("launching"),
        "{registered}"
    );

    // The HTTP read projects the framed registration.
    let (status, body) = http_json(
        &addr,
        "GET",
        "/api/v1/supervisor/sessions",
        Some(&access),
        None,
    );
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["sessions"].as_array().map(Vec::len), Some(1), "{body}");
    assert_eq!(
        body["sessions"][0]["threadId"],
        json!("thread-e2e"),
        "{body}"
    );
    assert_eq!(body["sessions"][0]["instanceId"], json!("work"), "{body}");
    assert_eq!(
        body["sessions"][0]["generation"],
        json!(generation),
        "{body}"
    );
    assert_eq!(body["sessions"][0]["status"], json!("launching"), "{body}");
    assert_eq!(body["sessions"][0]["startedAtMs"], json!(1_000), "{body}");

    // The HTTP plan routes use the same dispatcher.
    let (status, body) = http_json(
        &addr,
        "GET",
        "/api/v1/supervisor/providers/codex/plan",
        Some(&access),
        None,
    );
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["plan"]["lane"], json!("codex_json_rpc"), "{body}");
    let (status, body) = http_json(
        &addr,
        "GET",
        "/api/v1/supervisor/providers/claude/plan",
        Some(&access),
        None,
    );
    assert_eq!(status, 200, "{body}");
    assert_eq!(
        body["plan"]["class"],
        json!("class3_node_sidecar"),
        "{body}"
    );
    assert_eq!(body["plan"]["lane"], json!("node_sidecar"), "{body}");
    let (status, body) = http_json(
        &addr,
        "GET",
        "/api/v1/supervisor/providers/not-a-provider/plan",
        Some(&access),
        None,
    );
    assert_eq!(status, 404, "{body}");
    assert_eq!(body["error"]["code"], json!("provider_not_found"), "{body}");

    // A stale generation cannot update the live session.
    let stale_update = client.request(
        json!(6),
        "supervisor.updateSessionState",
        json!({
            "threadId": "thread-e2e",
            "generation": replacement.clone(),
            "status": "error",
            "attention": "error",
            "updatedAtMs": 2_000,
        }),
    );
    assert_eq!(stale_update["ok"], json!(false), "{stale_update}");
    assert_eq!(
        stale_update["error"]["code"],
        json!("generation_mismatch"),
        "{stale_update}"
    );
    let (_, body) = http_json(
        &addr,
        "GET",
        "/api/v1/supervisor/sessions",
        Some(&access),
        None,
    );
    assert_eq!(body["sessions"][0]["status"], json!("launching"), "{body}");

    // The owning generation updates the projected status and attention.
    let updated = client.request(
        json!(7),
        "supervisor.updateSessionState",
        json!({
            "threadId": "thread-e2e",
            "generation": generation.clone(),
            "status": "needs_approval",
            "attention": "needs_approval",
            "updatedAtMs": 2_000,
        }),
    );
    assert_eq!(updated["ok"], json!(true), "{updated}");
    assert_eq!(
        updated["result"]["session"]["status"],
        json!("needs_approval"),
        "{updated}"
    );
    let (_, body) = http_json(
        &addr,
        "GET",
        "/api/v1/supervisor/sessions",
        Some(&access),
        None,
    );
    assert_eq!(
        body["sessions"][0]["attention"],
        json!("needs_approval"),
        "{body}"
    );
    assert_eq!(body["sessions"][0]["updatedAtMs"], json!(2_000), "{body}");

    // Removal is fenced too: a stale exit leaves the session in place.
    let stale_remove = client.request(
        json!(8),
        "supervisor.removeSession",
        json!({"threadId": "thread-e2e", "generation": replacement}),
    );
    assert_eq!(stale_remove["ok"], json!(false), "{stale_remove}");
    assert_eq!(
        stale_remove["error"]["code"],
        json!("generation_mismatch"),
        "{stale_remove}"
    );
    let (_, body) = http_json(
        &addr,
        "GET",
        "/api/v1/supervisor/sessions",
        Some(&access),
        None,
    );
    assert_eq!(body["sessions"].as_array().map(Vec::len), Some(1), "{body}");

    // The owning generation removes the session and the projection empties.
    let removed = client.request(
        json!(9),
        "supervisor.removeSession",
        json!({"threadId": "thread-e2e", "generation": generation}),
    );
    assert_eq!(removed["ok"], json!(true), "{removed}");
    assert_eq!(
        removed["result"]["session"]["threadId"],
        json!("thread-e2e"),
        "{removed}"
    );
    let (status, body) = http_json(
        &addr,
        "GET",
        "/api/v1/supervisor/sessions",
        Some(&access),
        None,
    );
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["sessions"], json!([]), "{body}");

    drop(client);
    stop_on_stdin_eof(running);
}

#[test]
fn acp_manifests_load_class1_and_skills_scan_over_http_and_framed_ipc() {
    let dir = tempfile::tempdir().expect("tempdir");
    let root = dir.path().join("host-root");
    let manifests = dir.path().join("manifests.json");
    std::fs::write(
        &manifests,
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
    let manifests_arg = manifests.to_string_lossy().into_owned();

    let running = spawn_hostd(
        &root,
        &[
            "--exit-on-stdin-eof",
            "--framed-ipc",
            "--mint-pairing-token",
            "--acp-manifests",
            &manifests_arg,
        ],
    );
    let addr = format!("127.0.0.1:{}", running.port);
    let access = mint_access(&addr, &running);
    let token = running.ready["framedIpc"]["token"]
        .as_str()
        .expect("auto-generated framed IPC token")
        .to_owned();
    let mut client = FramedClient::connect(&running);
    client.authenticate(Some(&token));

    // The Class 1 manifest resolves over HTTP with its typed launch plan.
    let (status, body) = http_json(
        &addr,
        "GET",
        "/api/v1/supervisor/providers/qwen/plan",
        Some(&access),
        None,
    );
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["plan"]["class"], json!("class1_acp"), "{body}");
    assert_eq!(body["plan"]["lane"], json!("acp"), "{body}");
    assert_eq!(body["plan"]["manifest"]["id"], json!("qwen"), "{body}");
    assert_eq!(body["plan"]["manifest"]["binary"], json!("qwen"), "{body}");
    assert_eq!(
        body["plan"]["manifest"]["acpArgs"],
        json!(["--acp"]),
        "{body}"
    );

    // The same manifest resolves over framed IPC.
    let resolved = client.request(
        json!(1),
        "supervisor.resolveProvider",
        json!({"providerId": "qwen"}),
    );
    assert_eq!(resolved["ok"], json!(true), "{resolved}");
    assert_eq!(
        resolved["result"]["plan"]["class"],
        json!("class1_acp"),
        "{resolved}"
    );
    assert_eq!(
        resolved["result"]["plan"]["manifest"]["displayName"],
        json!("Qwen Code"),
        "{resolved}"
    );

    // Skills reads require the bearer.
    let (status, body) = http_json(&addr, "GET", "/api/v1/supervisor/skills", None, None);
    assert_eq!(status, 401, "{body}");
    // An explicit root is authorized before it is read: a path that does not
    // resolve is refused exactly like an unregistered one (no existence
    // oracle).
    let missing_root = dir.path().join("no-skills-here");
    let (status, body) = http_json(
        &addr,
        "GET",
        &format!("/api/v1/supervisor/skills?root={}", missing_root.display()),
        Some(&access),
        None,
    );
    assert_eq!(status, 403, "{body}");
    assert_eq!(
        body["error"]["code"],
        json!("forbidden_skill_root"),
        "{body}"
    );

    // An explicit directory root is scanned through the shared scanner once a
    // registered project owns that path.
    let skills_root = dir.path().join("skills");
    std::fs::create_dir_all(skills_root.join("research")).expect("create skills root");
    std::fs::write(
        skills_root.join("research/SKILL.md"),
        "---\nname: deep-research\ndescription: Research a topic across sources.\n---\n",
    )
    .expect("write skill");
    let (status, body) = http_json(
        &addr,
        "POST",
        "/api/v1/projects",
        Some(&access),
        Some(json!({
            "project": {
                "id": "p-skill-root",
                "name": "Skill Root Project",
                "location": {"kind": "posix", "path": skills_root.display().to_string()},
                "createdAt": "2026-01-01T00:00:00.000Z"
            },
            "sortOrder": 0
        })),
    );
    assert_eq!(status, 200, "{body}");
    let (status, body) = http_json(
        &addr,
        "GET",
        &format!("/api/v1/supervisor/skills?root={}", skills_root.display()),
        Some(&access),
        None,
    );
    assert_eq!(status, 200, "{body}");
    let skills = body["skills"].as_array().expect("skills array");
    assert_eq!(skills.len(), 1, "{body}");
    assert_eq!(skills[0]["name"], json!("deep-research"), "{body}");
    assert_eq!(
        skills[0]["description"],
        json!("Research a topic across sources."),
        "{body}"
    );
    assert!(
        skills[0]["path"]
            .as_str()
            .expect("skill path")
            .ends_with("SKILL.md"),
        "{body}"
    );

    // A directory outside both the host skills tree and every registered
    // project is refused even when it exists and contains a skill.
    let unregistered_root = dir.path().join("unregistered-skills");
    std::fs::create_dir_all(&unregistered_root).expect("create unregistered root");
    std::fs::write(
        unregistered_root.join("SKILL.md"),
        "---\nname: leaked\ndescription: Must not be scanned.\n---\n",
    )
    .expect("write unregistered skill");
    let (status, body) = http_json(
        &addr,
        "GET",
        &format!(
            "/api/v1/supervisor/skills?root={}",
            unregistered_root.display()
        ),
        Some(&access),
        None,
    );
    assert_eq!(status, 403, "{body}");
    assert_eq!(
        body["error"]["code"],
        json!("forbidden_skill_root"),
        "{body}"
    );

    // A symlinked request path is refused even when it resolves to an allowed
    // project tree.
    #[cfg(unix)]
    {
        let symlinked_root = dir.path().join("skills-link");
        std::os::unix::fs::symlink(&skills_root, &symlinked_root).expect("symlink skills root");
        let (status, body) = http_json(
            &addr,
            "GET",
            &format!(
                "/api/v1/supervisor/skills?root={}",
                symlinked_root.display()
            ),
            Some(&access),
            None,
        );
        assert_eq!(status, 403, "{body}");
        assert_eq!(
            body["error"]["code"],
            json!("forbidden_skill_root"),
            "{body}"
        );
    }

    // Without a root the host-owned `<root>/skills` directory is scanned.
    let host_skill = root.join("skills/ops");
    std::fs::create_dir_all(&host_skill).expect("create host skills root");
    std::fs::write(
        host_skill.join("SKILL.md"),
        "---\nname: host-ops\ndescription: Host defaults.\n---\n",
    )
    .expect("write host skill");
    let (status, body) = http_json(
        &addr,
        "GET",
        "/api/v1/supervisor/skills",
        Some(&access),
        None,
    );
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["skills"][0]["name"], json!("host-ops"), "{body}");

    drop(client);
    stop_on_stdin_eof(running);

    // A refused manifest document fails before the owner lease, so the same
    // root remains ownable afterwards.
    let invalid_manifests = dir.path().join("invalid-manifests.json");
    std::fs::write(&invalid_manifests, "{not json").expect("write invalid manifests");
    let invalid_arg = invalid_manifests.to_string_lossy().into_owned();
    let root_arg = root.to_string_lossy().into_owned();
    let output = run_to_exit(&[
        "--serve",
        "--root",
        &root_arg,
        "--acp-manifests",
        &invalid_arg,
        "--exit-on-stdin-eof",
    ]);
    assert!(!output.status.success(), "{output:?}");
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        stderr.contains("is not a valid manifest document"),
        "{stderr}"
    );

    // The refusal stranded no lease: a valid document still serves the root.
    let recovered = spawn_hostd(
        &root,
        &[
            "--exit-on-stdin-eof",
            "--mint-pairing-token",
            "--acp-manifests",
            &manifests_arg,
        ],
    );
    let recovered_addr = format!("127.0.0.1:{}", recovered.port);
    let recovered_access = mint_access(&recovered_addr, &recovered);
    let (status, body) = http_json(
        &recovered_addr,
        "GET",
        "/api/v1/supervisor/providers/qwen/plan",
        Some(&recovered_access),
        None,
    );
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["plan"]["class"], json!("class1_acp"), "{body}");
    stop_on_stdin_eof(recovered);
}

#[test]
fn owner_lease_is_exclusive_and_reacquired_after_clean_shutdown() {
    let dir = tempfile::tempdir().expect("tempdir");
    let root = dir.path().join("host-root");
    let first = spawn_hostd(&root, &["--exit-on-stdin-eof"]);
    let generation = first.ready["ownerGeneration"]
        .as_str()
        .expect("owner generation")
        .to_owned();
    assert!(root.join(".host-owner.sqlite").is_file());
    assert!(root.join(".host-owner.json").is_file());
    assert!(root.join(".host-data.sqlite").is_file());

    // A second owner on the same root fails closed while the first holds
    // the lease.
    let second = run_to_exit(&[
        "--serve",
        "--root",
        root.to_string_lossy().as_ref(),
        "--exit-on-stdin-eof",
    ]);
    assert!(!second.status.success(), "second owner must fail closed");
    let stderr = String::from_utf8_lossy(&second.stderr);
    assert!(
        stderr.contains("another owner"),
        "second owner stderr: {stderr}"
    );

    stop_on_stdin_eof(first);

    // Once the first owner shuts down cleanly, a new owner can take the
    // root under a fresh generation.
    let third = spawn_hostd(&root, &["--exit-on-stdin-eof"]);
    let new_generation = third.ready["ownerGeneration"]
        .as_str()
        .expect("new owner generation");
    assert_ne!(new_generation, generation);
    stop_on_stdin_eof(third);
}

#[test]
fn http_healthz_metrics_and_unknown_route_then_stdin_eof_shutdown() {
    let dir = tempfile::tempdir().expect("tempdir");
    let root = dir.path().join("host-root");
    let running = spawn_hostd(&root, &["--exit-on-stdin-eof"]);
    let addr = format!("127.0.0.1:{}", running.port);
    let generation = running.ready["ownerGeneration"]
        .as_str()
        .expect("owner generation")
        .to_owned();

    let (status, body) = http_get(&addr, "/healthz");
    assert_eq!(status, 200);
    assert_eq!(body, json!({ "ok": true }));

    let (status, body) = http_get(&addr, "/metrics");
    assert_eq!(status, 200);
    assert_eq!(body["ok"], json!(true));
    assert_eq!(body["ownerGeneration"], generation.as_str());
    assert!(body["uptimeMs"].is_u64(), "{body}");
    assert!(body["requestsTotal"].is_u64(), "{body}");
    assert!(body["helpers"].is_object(), "{body}");

    let (status, body) = http_get(&addr, "/definitely-not-a-route");
    assert_eq!(status, 404);
    assert_eq!(body["error"]["code"], json!("not_found"));
    assert!(
        body["error"]["message"]
            .as_str()
            .is_some_and(|message| !message.is_empty()),
        "{body}"
    );

    stop_on_stdin_eof(running);
}

#[test]
fn serve_writes_a_timestamped_host_log_that_poracode_cli_logs_can_tail() {
    let dir = tempfile::tempdir().expect("tempdir");
    let root = dir.path().join("host-root");
    let running = spawn_hostd(&root, &["--exit-on-stdin-eof"]);
    let port = running.port;
    let log_path = root.join("logs").join("host.log");

    let while_serving = std::fs::read_to_string(&log_path).expect("host log while serving");
    assert!(
        while_serving.contains(" [poracode-hostd] starting "),
        "{while_serving}"
    );
    assert!(
        while_serving.contains(&format!(" [poracode-hostd] ready http://127.0.0.1:{port} ")),
        "{while_serving}"
    );
    assert!(
        !while_serving.contains("[poracode-hostd] shutdown"),
        "{while_serving}"
    );
    for line in while_serving.lines() {
        let stamp = line.get(..24).unwrap_or_default();
        assert_eq!(stamp.get(4..5), Some("-"), "{line}");
        assert_eq!(stamp.get(7..8), Some("-"), "{line}");
        assert_eq!(stamp.get(10..11), Some("T"), "{line}");
        assert_eq!(stamp.get(19..20), Some("."), "{line}");
        assert_eq!(stamp.get(23..24), Some("Z"), "{line}");
    }

    stop_on_stdin_eof(running);

    let after_shutdown = std::fs::read_to_string(&log_path).expect("host log after shutdown");
    assert!(
        after_shutdown.contains(" [poracode-hostd] shutdown"),
        "{after_shutdown}"
    );
    assert!(
        after_shutdown.len() > while_serving.len(),
        "{after_shutdown}"
    );
    assert!(after_shutdown.ends_with('\n'), "{after_shutdown}");
}

#[test]
fn unwritable_host_log_path_does_not_block_serving() {
    let dir = tempfile::tempdir().expect("tempdir");
    let root = dir.path().join("host-root");
    std::fs::create_dir_all(&root).expect("host root");
    // `<root>/logs` as a file makes the log directory uncreatable; the owner
    // must still start and serve.
    std::fs::write(root.join("logs"), b"not a directory").expect("blocking logs file");

    let running = spawn_hostd(&root, &["--exit-on-stdin-eof"]);
    let (status, body) = http_get(&format!("127.0.0.1:{}", running.port), "/healthz");
    assert_eq!(status, 200);
    assert_eq!(body, json!({ "ok": true }));
    stop_on_stdin_eof(running);
}

#[test]
fn metrics_rejects_non_loopback_peers() {
    // A UDP "connect" only fixes the peer address; it sends no traffic.
    let probe = match UdpSocket::bind("0.0.0.0:0") {
        Ok(socket) => socket,
        Err(_) => return,
    };
    if probe.connect("192.0.2.1:80").is_err() {
        return;
    }
    let local = match probe.local_addr() {
        Ok(addr) if !addr.ip().is_loopback() => addr.ip().to_string(),
        _ => return,
    };

    let dir = tempfile::tempdir().expect("tempdir");
    let root = dir.path().join("host-root");
    let running = spawn_hostd(&root, &["--exit-on-stdin-eof", "--host", "0.0.0.0"]);
    // Some environments cannot route to their own primary address; the
    // loopback guard itself is covered deterministically by the unit test
    // in http.rs, so a connect failure here only skips the live probe.
    let target: std::net::SocketAddr = format!("{local}:{}", running.port)
        .parse()
        .expect("non-loopback target addr");
    if let Ok(mut stream) = TcpStream::connect_timeout(&target, Duration::from_secs(5)) {
        let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
        let _ = write!(
            stream,
            "GET /metrics HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n"
        );
        let mut raw = String::new();
        if stream.read_to_string(&mut raw).is_ok() {
            let body_text = raw.split("\r\n\r\n").nth(1).unwrap_or("");
            let body: Value = serde_json::from_str(body_text).expect("metrics JSON");
            assert!(raw.starts_with("HTTP/1.1 403"), "{raw}");
            assert_eq!(body["error"]["code"], json!("metrics_loopback_only"));
        }
    }
    stop_on_stdin_eof(running);
}

#[cfg(unix)]
#[test]
fn sigterm_shuts_down_cleanly_and_releases_the_lease() {
    let dir = tempfile::tempdir().expect("tempdir");
    let root = dir.path().join("host-root");
    let mut running = spawn_hostd(&root, &[]);
    let pid = running.child.id();
    let status = Command::new("kill")
        .arg("-TERM")
        .arg(pid.to_string())
        .status()
        .expect("run kill");
    assert!(status.success());
    wait_success(&mut running.child);

    // The lease was released: a fresh owner can serve the same root.
    let again = spawn_hostd(&root, &["--exit-on-stdin-eof"]);
    stop_on_stdin_eof(again);
}

#[cfg(unix)]
fn write_fake_helper(dir: &Path, name: &str, hello_json: &str) -> std::path::PathBuf {
    use std::os::unix::fs::PermissionsExt;
    let path = dir.join(name);
    std::fs::write(&path, format!("#!/bin/sh\nprintf '%s\\n' '{hello_json}'\n"))
        .expect("write fake helper");
    let mut permissions = std::fs::metadata(&path)
        .expect("helper metadata")
        .permissions();
    permissions.set_mode(0o755);
    std::fs::set_permissions(&path, permissions).expect("chmod fake helper");
    path
}

#[cfg(unix)]
#[test]
fn configured_helper_hello_identities_are_verified_and_recorded() {
    let dir = tempfile::tempdir().expect("tempdir");
    let execd = write_fake_helper(
        dir.path(),
        "fake-execd",
        r#"{"helper":"poracode-execd","helperVersion":"0.5.0","protocolVersion":5,"platform":"darwin","arch":"arm64","capabilities":["posix-pty-v1"]}"#,
    );
    let writer = write_fake_helper(
        dir.path(),
        "fake-hostdb-writer",
        r#"{"helper":"poracode-hostdb-writer","helperVersion":"0.1.0","protocolVersion":1}"#,
    );
    let root = dir.path().join("host-root");
    let running = spawn_hostd(
        &root,
        &[
            "--exit-on-stdin-eof",
            "--execd",
            execd.to_string_lossy().as_ref(),
            "--hostdb-writer",
            writer.to_string_lossy().as_ref(),
        ],
    );
    let helpers = &running.ready["helpers"];
    assert_eq!(helpers["execd"]["helper"], "poracode-execd");
    assert_eq!(helpers["execd"]["helperVersion"], "0.5.0");
    assert_eq!(helpers["execd"]["protocolVersion"], 5);
    assert_eq!(helpers["hostdb-writer"]["helper"], "poracode-hostdb-writer");
    assert_eq!(helpers["hostdb-writer"]["protocolVersion"], 1);

    let addr = format!("127.0.0.1:{}", running.port);
    let (status, body) = http_get(&addr, "/metrics");
    assert_eq!(status, 200);
    assert_eq!(body["helpers"]["execd"]["helperVersion"], "0.5.0");
    stop_on_stdin_eof(running);

    // A helper reporting the wrong identity fails verification closed.
    let wrong = write_fake_helper(
        dir.path(),
        "wrong-helper",
        r#"{"helper":"poracode-hostd","helperVersion":"0.1.0","protocolVersion":1}"#,
    );
    let output = run_to_exit(&[
        "--serve",
        "--root",
        dir.path().join("other-root").to_string_lossy().as_ref(),
        "--execd",
        wrong.to_string_lossy().as_ref(),
    ]);
    assert!(!output.status.success());
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(stderr.contains("verification failed"), "stderr: {stderr}");
}

// ── Track 2: embedded DB, pairing auth, WS, static web ────────────────

/// Raw HTTP round-trip returning (status, head, body-text).
fn http_raw(
    addr: &str,
    method: &str,
    path: &str,
    headers: &[(&str, &str)],
    body: Option<&str>,
) -> (u16, String, String) {
    let target: std::net::SocketAddr = addr.parse().expect("http target addr");
    let mut stream =
        TcpStream::connect_timeout(&target, Duration::from_secs(10)).expect("connect hostd");
    stream
        .set_read_timeout(Some(Duration::from_secs(10)))
        .expect("read timeout");
    let mut request =
        format!("{method} {path} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n");
    for (name, value) in headers {
        request.push_str(&format!("{name}: {value}\r\n"));
    }
    if let Some(payload) = body {
        request.push_str(&format!(
            "Content-Type: application/json\r\nContent-Length: {}\r\n",
            payload.len()
        ));
    }
    request.push_str("\r\n");
    if let Some(payload) = body {
        request.push_str(payload);
    }
    stream.write_all(request.as_bytes()).expect("write request");
    let mut raw = String::new();
    stream.read_to_string(&mut raw).expect("read response");
    let status: u16 = raw
        .lines()
        .next()
        .expect("status line")
        .split_whitespace()
        .nth(1)
        .expect("status code")
        .parse()
        .expect("status code number");
    let (head, body_text) = match raw.split_once("\r\n\r\n") {
        Some((head, body)) => (head.to_owned(), body.to_owned()),
        None => (raw.clone(), String::new()),
    };
    (status, head, body_text)
}

fn http_json(
    addr: &str,
    method: &str,
    path: &str,
    bearer: Option<&str>,
    body: Option<Value>,
) -> (u16, Value) {
    let mut headers: Vec<(&str, &str)> = Vec::new();
    if let Some(token) = bearer {
        // Keep the token alive for the call by leaking one small string.
        headers.push((
            "Authorization",
            Box::leak(format!("Bearer {token}").into_boxed_str()),
        ));
    }
    let payload = body.map(|value| value.to_string());
    let (status, _head, body_text) = http_raw(addr, method, path, &headers, payload.as_deref());
    let parsed: Value = serde_json::from_str(&body_text)
        .unwrap_or_else(|_| serde_json::Value::String(body_text.clone()));
    (status, parsed)
}

/// Seed `<root>/state.sqlite` through the embedded writer (the in-process
/// `poracode-hostd` library surface), then shut it down cleanly so the
/// spawned daemon can own the same file.
fn seed_host_database(root: &Path) {
    let db = poracode_hostd::db::EmbeddedDb::open(&root.join("state.sqlite")).expect("seed open");
    db.execute_op(
        "upsert_project",
        &json!({
            "project": {"id": "p-seed", "name": "Seeded Project", "location": {"kind": "posix", "path": "/tmp/seeded"}, "createdAt": "2026-01-01T00:00:00.000Z"},
            "sortOrder": 0
        }),
    )
    .expect("seed project");
    db.execute_op(
        "upsert_thread",
        &json!({
            "thread": {"id": "t-seed", "projectId": "p-seed", "title": "Needle Thread", "agentKind": "claude", "config": {"model": "m"}, "status": "inactive", "attention": "none", "createdAt": "2026-01-01T00:00:00.000Z", "updatedAt": "2026-01-01T00:00:00.000Z"},
            "sortOrder": 0
        }),
    )
    .expect("seed thread");
    db.execute_op(
        "set_state",
        &json!({"key": "shared-settings", "value": "{\"theme\":\"dark\"}"}),
    )
    .expect("seed settings");
    db.clean_shutdown();
}

fn exchange_pairing(addr: &str, pairing: &str) -> Value {
    let (status, body) = http_json(
        addr,
        "POST",
        "/oauth/token",
        None,
        Some(json!({ "grantType": "pairing-token", "credential": pairing })),
    );
    assert_eq!(status, 200, "pairing exchange failed: {body}");
    assert!(
        body["accessToken"]
            .as_str()
            .expect("access token")
            .starts_with("lc_access_"),
        "{body}"
    );
    body
}

fn exchange_refresh(addr: &str, refresh: &str) -> Value {
    let (status, body) = http_json(
        addr,
        "POST",
        "/oauth/token",
        None,
        Some(json!({ "grantType": "refresh_token", "refreshToken": refresh })),
    );
    assert_eq!(status, 200, "refresh exchange failed: {body}");
    body
}

#[test]
fn pairing_refresh_and_authenticated_reads_return_seeded_data() {
    let dir = tempfile::tempdir().expect("tempdir");
    let root = dir.path().join("host-root");
    seed_host_database(&root);
    let running = spawn_hostd(&root, &["--exit-on-stdin-eof", "--mint-pairing-token"]);
    let addr = format!("127.0.0.1:{}", running.port);
    let pairing = running.ready["pairingToken"]
        .as_str()
        .expect("minted pairing token in ready line")
        .to_owned();
    assert!(pairing.starts_with("lc_pair_"), "{pairing}");
    assert!(root.join("remote-access-auth.json").is_file());

    let grant = exchange_pairing(&addr, &pairing);
    let access = grant["accessToken"].as_str().expect("access").to_owned();
    let refresh = grant["refreshToken"].as_str().expect("refresh").to_owned();
    assert!(grant["sessionId"].is_string(), "{grant}");
    assert!(
        grant["scopes"]
            .as_array()
            .expect("scopes")
            .iter()
            .any(|scope| scope == "session:read"),
        "{grant}"
    );

    // The pairing credential is single-use.
    let (status, _) = http_json(
        &addr,
        "POST",
        "/oauth/token",
        None,
        Some(json!({ "grantType": "pairing-token", "credential": pairing })),
    );
    assert_eq!(status, 401);

    let (status, body) = http_json(&addr, "GET", "/api/projects", Some(&access), None);
    assert_eq!(status, 200, "{body}");
    assert!(
        body["projects"]
            .as_array()
            .expect("projects")
            .iter()
            .any(|project| project["name"] == "Seeded Project" && project["id"] == "p-seed"),
        "{body}"
    );

    let (status, body) = http_json(
        &addr,
        "GET",
        "/api/threads?projectId=p-seed",
        Some(&access),
        None,
    );
    assert_eq!(status, 200, "{body}");
    assert!(
        body["threads"]
            .as_array()
            .expect("threads")
            .iter()
            .any(|thread| thread["title"] == "Needle Thread"),
        "{body}"
    );

    let (status, body) = http_json(&addr, "GET", "/api/snapshot", Some(&access), None);
    assert_eq!(status, 200, "{body}");
    assert!(body["snapshotSeq"].is_u64(), "{body}");
    assert!(body["snapshotEpoch"].is_string(), "{body}");
    assert!(body["runtimeSummariesByThread"].is_object(), "{body}");
    assert!(body["gitSummariesByThread"].is_object(), "{body}");
    assert!(body["updatedAt"].is_string(), "{body}");
    assert_eq!(body["projects"].as_array().expect("projects").len(), 1);
    assert_eq!(body["threads"].as_array().expect("threads").len(), 1);

    let (status, body) = http_json(
        &addr,
        "GET",
        "/api/search/conversations?q=Needle",
        Some(&access),
        None,
    );
    assert_eq!(status, 200, "{body}");
    assert!(
        body["results"]
            .as_array()
            .expect("results")
            .iter()
            .any(|hit| hit["threadId"] == "t-seed"),
        "{body}"
    );

    // An empty query is refused instead of dumping the whole database.
    for path in ["/api/search/conversations?q=", "/api/search/conversations"] {
        let (status, body) = http_json(&addr, "GET", path, Some(&access), None);
        assert_eq!(status, 400, "{path}: {body}");
        assert_eq!(body["error"]["code"], json!("invalid_search_query"));
    }

    // JSON/auth responses carry the safe header set.
    let auth_header = format!("Bearer {access}");
    let (status, head, _) = http_raw(
        &addr,
        "GET",
        "/api/projects",
        &[("Authorization", auth_header.as_str())],
        None,
    );
    assert_eq!(status, 200);
    let lower_head = head.to_ascii_lowercase();
    assert!(lower_head.contains("cache-control: no-store"), "{head}");
    assert!(
        lower_head.contains("x-content-type-options: nosniff"),
        "{head}"
    );

    let (status, body) = http_json(&addr, "GET", "/api/settings", Some(&access), None);
    assert_eq!(status, 200, "{body}");
    assert_eq!(
        body["settings"]["shared-settings"]["theme"], "dark",
        "{body}"
    );

    let (status, body) = http_json(
        &addr,
        "GET",
        "/api/threads/t-seed/history",
        Some(&access),
        None,
    );
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["thread"]["title"], "Needle Thread", "{body}");

    // Missing threads still 404 with the same wire shape on every read.
    for path in [
        "/api/threads/missing/history",
        "/api/threads/missing/items",
        "/api/threads/missing/turns",
    ] {
        let (status, body) = http_json(&addr, "GET", path, Some(&access), None);
        assert_eq!(status, 404, "{path}: {body}");
        assert_eq!(
            body["error"]["code"],
            json!("thread_not_found"),
            "{path}: {body}"
        );
    }

    // Refresh rotates the pair on the same session...
    let (status, rotated) = http_json(
        &addr,
        "POST",
        "/oauth/token",
        None,
        Some(json!({ "grantType": "refresh_token", "refreshToken": refresh })),
    );
    assert_eq!(status, 200, "{rotated}");
    assert_ne!(rotated["accessToken"], grant["accessToken"]);
    assert_ne!(rotated["refreshToken"], grant["refreshToken"]);
    assert_eq!(rotated["sessionId"], grant["sessionId"]);

    // A replay while the successor is untouched re-rotates instead of revoking.
    let replayed = exchange_refresh(&addr, &refresh);
    assert_eq!(replayed["sessionId"], grant["sessionId"]);

    // Using the successor bearer closes the grace...
    let replay_access = replayed["accessToken"].as_str().expect("replay access");
    let (status, _) = http_json(&addr, "GET", "/api/projects", Some(replay_access), None);
    assert_eq!(status, 200);
    // ...and then reusing the rotated-out refresh token revokes the family.
    let (status, body) = http_json(
        &addr,
        "POST",
        "/oauth/token",
        None,
        Some(json!({ "grantType": "refresh_token", "refreshToken": refresh })),
    );
    assert_eq!(status, 401, "{body}");
    assert_eq!(body["error"]["code"], json!("refresh_token_reused"));
    let (status, _) = http_json(&addr, "GET", "/api/projects", Some(replay_access), None);
    assert_eq!(status, 401);

    stop_on_stdin_eof(running);
}

#[test]
fn auth_sessions_list_and_revoke_reject_the_revoked_token() {
    fn assert_no_auth_secrets(value: &Value) {
        match value {
            Value::Object(map) => {
                for (key, child) in map {
                    assert!(
                        !matches!(
                            key.as_str(),
                            "tokenHash"
                                | "refreshTokenHash"
                                | "accessToken"
                                | "refreshToken"
                                | "pairingCredentials"
                        ),
                        "session list leaked {key}: {value}"
                    );
                    assert_no_auth_secrets(child);
                }
            }
            Value::Array(items) => {
                for item in items {
                    assert_no_auth_secrets(item);
                }
            }
            _ => {}
        }
    }

    let dir = tempfile::tempdir().expect("tempdir");
    let root = dir.path().join("host-root");
    std::fs::create_dir_all(&root).expect("create host root");
    let auth_path = root.join("remote-access-auth.json");
    // Seed two paired sessions with client metadata before hostd takes the
    // root: one operator and one read-only observer.
    let seeded = poracode_hostd::auth::AuthStore::open(&auth_path);
    let (pairing_one, _, _) = seeded.mint_pairing().expect("mint operator pairing");
    let operator = seeded
        .exchange_pairing(
            &pairing_one,
            None,
            Some(json!({"label": "Studio Mac", "os": "macOS", "deviceType": "desktop"})),
        )
        .expect("operator session");
    let (pairing_two, _, _) = seeded.mint_pairing().expect("mint observer pairing");
    let observer = seeded
        .exchange_pairing(
            &pairing_two,
            Some(&["session:read".to_owned()]),
            Some(json!({"label": "Phone", "deviceType": "mobile"})),
        )
        .expect("observer session");
    let (pairing_three, _, _) = seeded.mint_pairing().expect("mint target pairing");
    let target = seeded
        .exchange_pairing(
            &pairing_three,
            None,
            Some(json!({"label": "Old Laptop", "deviceType": "desktop"})),
        )
        .expect("target session");
    drop(seeded);
    let operator_access = operator["accessToken"]
        .as_str()
        .expect("operator access")
        .to_owned();
    let observer_access = observer["accessToken"]
        .as_str()
        .expect("observer access")
        .to_owned();
    let operator_id = operator["sessionId"]
        .as_str()
        .expect("operator session id")
        .to_owned();
    let observer_id = observer["sessionId"]
        .as_str()
        .expect("observer session id")
        .to_owned();
    let target_access = target["accessToken"]
        .as_str()
        .expect("target access")
        .to_owned();
    let target_id = target["sessionId"]
        .as_str()
        .expect("target session id")
        .to_owned();

    let running = spawn_hostd(&root, &["--exit-on-stdin-eof"]);
    let addr = format!("127.0.0.1:{}", running.port);

    // The management routes are authenticated.
    let (status, body) = http_json(&addr, "GET", "/api/v1/auth/sessions", None, None);
    assert_eq!(status, 401, "{body}");
    let (status, body) = http_json(
        &addr,
        "DELETE",
        &format!("/api/v1/auth/sessions/{observer_id}"),
        None,
        None,
    );
    assert_eq!(status, 401, "{body}");

    // Read-only sessions may list but never revoke.
    let (status, body) = http_json(
        &addr,
        "DELETE",
        &format!("/api/v1/auth/sessions/{target_id}"),
        Some(&observer_access),
        None,
    );
    assert_eq!(status, 403, "{body}");
    assert_eq!(body["error"]["code"], json!("missing_scope"), "{body}");

    let (status, body) = http_json(
        &addr,
        "GET",
        "/api/v1/auth/sessions",
        Some(&observer_access),
        None,
    );
    assert_eq!(status, 200, "{body}");
    assert_no_auth_secrets(&body);
    let sessions = body["sessions"].as_array().expect("sessions");
    assert_eq!(sessions.len(), 3, "{body}");
    for row in sessions {
        // Exact `remoteAccessSessionSchema` wire shape: token hashes never
        // appear, and the old hostd field names are gone.
        let object = row.as_object().expect("session row object");
        let mut keys: Vec<&str> = object.keys().map(String::as_str).collect();
        keys.sort_unstable();
        let mut expected = vec!["connected", "expiresAt", "id", "issuedAt", "scopes"];
        if row.get("client").is_some() {
            expected.push("client");
        }
        if row.get("lastConnectedAt").is_some() {
            expected.push("lastConnectedAt");
        }
        expected.sort_unstable();
        assert_eq!(keys, expected, "{row}");
        for field in ["id", "scopes", "issuedAt", "expiresAt", "connected"] {
            assert!(row.get(field).is_some(), "{field} missing: {row}");
        }
        assert!(row["connected"].as_bool().is_some(), "{row}");
        assert!(
            row["issuedAt"].as_str().is_some_and(|v| v.ends_with('Z')),
            "{row}"
        );
        assert!(
            row["expiresAt"].as_str().is_some_and(|v| v.ends_with('Z')),
            "{row}"
        );
    }
    let operator_row = sessions
        .iter()
        .find(|row| row["id"] == json!(operator_id))
        .expect("operator session listed");
    assert_eq!(
        operator_row["client"],
        json!({"label": "Studio Mac", "os": "macOS", "deviceType": "desktop"}),
        "{body}"
    );
    assert_eq!(
        operator_row["scopes"].as_array().expect("scopes").len(),
        7,
        "{body}"
    );
    let observer_row = sessions
        .iter()
        .find(|row| row["id"] == json!(observer_id))
        .expect("observer session listed");
    assert_eq!(
        observer_row["client"],
        json!({"label": "Phone", "deviceType": "mobile"}),
        "{body}"
    );
    assert_eq!(observer_row["scopes"], json!(["session:read"]), "{body}");
    let target_row = sessions
        .iter()
        .find(|row| row["id"] == json!(target_id))
        .expect("target session listed");
    assert_eq!(
        target_row["client"],
        json!({"label": "Old Laptop", "deviceType": "desktop"}),
        "{body}"
    );
    // No WebSocket is open yet, so every row is disconnected. The listing
    // request itself is the observer's authenticated API activity, which
    // records its `lastConnectedAt`; the other sessions have made none.
    for row in [operator_row, target_row] {
        assert_eq!(row["connected"], json!(false), "{body}");
        assert!(row.get("lastConnectedAt").is_none(), "{row}");
    }
    assert_eq!(observer_row["connected"], json!(false), "{body}");
    assert!(
        observer_row["lastConnectedAt"]
            .as_str()
            .is_some_and(|v| v.ends_with('Z')),
        "{observer_row}"
    );

    // Revoke the target session while its own WS and the observer's WS are
    // both live. The observer sees the broadcast; the revoked socket closes
    // with 1008 before any broadcast reaches it.
    let (mut revoked_ws, _ready) = ws_connect(&addr, &target_access, "");
    let (mut observer_ws, _ready) = ws_connect(&addr, &observer_access, "");
    // Live upgraded connections are reflected as `connected: true`, and the
    // upgrade records `lastConnectedAt` for that session.
    let (status, body) = http_json(
        &addr,
        "GET",
        "/api/v1/auth/sessions",
        Some(&operator_access),
        None,
    );
    assert_eq!(status, 200, "{body}");
    let sessions = body["sessions"].as_array().expect("sessions");
    let live_row = |id: &str| {
        sessions
            .iter()
            .find(|row| row["id"] == json!(id))
            .expect("session listed")
    };
    for id in [&target_id, &observer_id] {
        let row = live_row(id);
        assert_eq!(row["connected"], json!(true), "{body}");
        assert!(
            row["lastConnectedAt"]
                .as_str()
                .is_some_and(|v| v.ends_with('Z')),
            "{row}"
        );
    }
    assert_eq!(live_row(&operator_id)["connected"], json!(false), "{body}");
    let (status, body) = http_json(
        &addr,
        "DELETE",
        &format!("/api/v1/auth/sessions/{target_id}"),
        Some(&operator_access),
        None,
    );
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["deleted"], json!(true), "{body}");
    let event = read_ws_json(&mut observer_ws);
    assert_eq!(event["type"], json!("event"), "{event}");
    assert_eq!(
        event["event"]["type"],
        json!("auth-session-revoked"),
        "{event}"
    );
    assert_eq!(event["event"]["sessionId"], json!(target_id), "{event}");
    let (opcode, payload) = revoked_ws.read_frame();
    assert_eq!(opcode, 8, "revoked session must get a close frame");
    assert_eq!(payload, 1008u16.to_be_bytes(), "close code must be 1008");
    revoked_ws.expect_eof();

    // The revoked session's bearer is rejected from then on.
    let (status, body) = http_json(&addr, "GET", "/api/projects", Some(&target_access), None);
    assert_eq!(status, 401, "{body}");
    assert_eq!(
        body["error"]["code"],
        json!("invalid_access_token"),
        "{body}"
    );

    // Listing again drops the revoked session, and a repeated revoke is an
    // idempotent no-op.
    let (status, body) = http_json(
        &addr,
        "GET",
        "/api/v1/auth/sessions",
        Some(&observer_access),
        None,
    );
    assert_eq!(status, 200, "{body}");
    let sessions = body["sessions"].as_array().expect("sessions");
    assert_eq!(sessions.len(), 2, "{body}");
    assert!(
        sessions.iter().all(|row| row["id"] != json!(target_id)),
        "{body}"
    );
    let observer_row = sessions
        .iter()
        .find(|row| row["id"] == json!(observer_id))
        .expect("observer session listed");
    assert_eq!(observer_row["connected"], json!(true), "{body}");
    let operator_row = sessions
        .iter()
        .find(|row| row["id"] == json!(operator_id))
        .expect("operator session listed");
    assert_eq!(operator_row["connected"], json!(false), "{body}");
    let (status, body) = http_json(
        &addr,
        "DELETE",
        &format!("/api/v1/auth/sessions/{target_id}"),
        Some(&operator_access),
        None,
    );
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["deleted"], json!(false), "{body}");
    // The other sessions' bearers still work.
    let (status, body) = http_json(&addr, "GET", "/api/projects", Some(&observer_access), None);
    assert_eq!(status, 200, "{body}");
    let (status, body) = http_json(
        &addr,
        "GET",
        "/api/v1/auth/sessions",
        Some(&operator_access),
        None,
    );
    assert_eq!(status, 200, "{body}");

    // The revocation is persisted, with the old hashes retained only in the
    // revocation list.
    let persisted: Value =
        serde_json::from_str(&std::fs::read_to_string(&auth_path).expect("read auth file"))
            .expect("auth JSON");
    let persisted_ids: Vec<&str> = persisted["accessSessions"]
        .as_array()
        .expect("access sessions")
        .iter()
        .filter_map(|row| row["id"].as_str())
        .collect();
    assert_eq!(persisted_ids.len(), 2, "{persisted}");
    assert!(persisted_ids.contains(&operator_id.as_str()), "{persisted}");
    assert!(persisted_ids.contains(&observer_id.as_str()), "{persisted}");
    assert!(!persisted_ids.contains(&target_id.as_str()), "{persisted}");
    assert_eq!(
        persisted["revokedTokenHashes"]
            .as_array()
            .expect("revoked hashes")
            .len(),
        2,
        "{persisted}"
    );

    observer_ws.send_frame(8, b"");
    let _ = observer_ws.read_frame();
    // Once the socket closes its latch deregisters: the session list reports
    // `connected: false`, while `lastConnectedAt` stays recorded.
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        let (status, body) = http_json(
            &addr,
            "GET",
            "/api/v1/auth/sessions",
            Some(&operator_access),
            None,
        );
        assert_eq!(status, 200, "{body}");
        let sessions = body["sessions"].as_array().expect("sessions");
        let observer_row = sessions
            .iter()
            .find(|row| row["id"] == json!(observer_id))
            .expect("observer session listed");
        if observer_row["connected"] == json!(false) {
            assert!(
                observer_row["lastConnectedAt"]
                    .as_str()
                    .is_some_and(|v| v.ends_with('Z')),
                "{observer_row}"
            );
            break;
        }
        assert!(
            Instant::now() < deadline,
            "observer stayed connected: {body}"
        );
        std::thread::sleep(Duration::from_millis(20));
    }
    stop_on_stdin_eof(running);
}

#[test]
fn concurrent_websockets_keep_a_session_connected_until_the_last_closes() {
    let dir = tempfile::tempdir().expect("tempdir");
    let root = dir.path().join("host-root");
    let running = spawn_hostd(&root, &["--exit-on-stdin-eof", "--mint-pairing-token"]);
    let addr = format!("127.0.0.1:{}", running.port);
    let access = mint_access(&addr, &running);
    let (status, body) = http_json(&addr, "GET", "/api/v1/auth/sessions", Some(&access), None);
    assert_eq!(status, 200, "{body}");
    let session_id = body["sessions"]
        .as_array()
        .expect("sessions")
        .first()
        .expect("paired session listed")["id"]
        .as_str()
        .expect("session id")
        .to_owned();

    fn connected(addr: &str, access: &str, session_id: &str) -> bool {
        let (status, body) = http_json(addr, "GET", "/api/v1/auth/sessions", Some(access), None);
        assert_eq!(status, 200, "{body}");
        let row = body["sessions"]
            .as_array()
            .expect("sessions")
            .iter()
            .find(|row| row["id"] == json!(session_id))
            .expect("session listed");
        row["connected"].as_bool().expect("connected flag")
    }

    // Two upgraded connections for the same paired session.
    let (mut first, _ready) = ws_connect(&addr, &access, "");
    let (mut second, _ready) = ws_connect(&addr, &access, "");
    assert!(connected(&addr, &access, &session_id));

    // Closing one connection leaves the session connected: the surviving
    // socket's latch still reports it as open.
    first.send_frame(8, b"");
    let (opcode, _payload) = first.read_frame();
    assert_eq!(opcode, 8, "close must be echoed");
    first.expect_eof();
    assert!(
        connected(&addr, &access, &session_id),
        "the session must stay connected while its second socket is live"
    );

    // Closing the last connection flips the session to disconnected.
    second.send_frame(8, b"");
    let (opcode, _payload) = second.read_frame();
    assert_eq!(opcode, 8, "close must be echoed");
    second.expect_eof();
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        if !connected(&addr, &access, &session_id) {
            break;
        }
        assert!(
            Instant::now() < deadline,
            "session stayed connected after every socket closed"
        );
        std::thread::sleep(Duration::from_millis(20));
    }
    stop_on_stdin_eof(running);
}

#[test]
fn unauthenticated_projects_returns_401() {
    let dir = tempfile::tempdir().expect("tempdir");
    let root = dir.path().join("host-root");
    let running = spawn_hostd(&root, &["--exit-on-stdin-eof"]);
    let addr = format!("127.0.0.1:{}", running.port);

    let (status, body) = http_json(&addr, "GET", "/api/projects", None, None);
    assert_eq!(status, 401);
    assert_eq!(body["error"]["code"], json!("invalid_access_token"));
    assert!(body["error"]["message"].is_string(), "{body}");

    let (status, body) = http_json(&addr, "GET", "/api/projects", Some("lc_access_bogus"), None);
    assert_eq!(status, 401);
    assert_eq!(body["error"]["code"], json!("invalid_access_token"));

    stop_on_stdin_eof(running);
}

#[test]
fn truncated_request_head_closes_without_dispatching() {
    let dir = tempfile::tempdir().expect("tempdir");
    let root = dir.path().join("host-root");
    let running = spawn_hostd(&root, &["--exit-on-stdin-eof"]);
    let target: std::net::SocketAddr = format!("127.0.0.1:{}", running.port)
        .parse()
        .expect("target addr");
    let mut stream =
        TcpStream::connect_timeout(&target, Duration::from_secs(10)).expect("connect hostd");
    stream
        .set_read_timeout(Some(Duration::from_secs(10)))
        .expect("read timeout");
    stream
        .write_all(b"GET /healthz HTTP/1.1\r\nHost: localhost\r\n")
        .expect("write partial head");
    stream
        .shutdown(std::net::Shutdown::Write)
        .expect("shutdown write");
    let mut raw = String::new();
    stream.read_to_string(&mut raw).expect("read response");
    assert!(
        raw.is_empty(),
        "truncated head must close without dispatching: {raw}"
    );
    stop_on_stdin_eof(running);
}

struct WsClient {
    stream: TcpStream,
    leftover: Vec<u8>,
    pos: usize,
}

impl WsClient {
    fn read_exact(&mut self, out: &mut [u8]) {
        let mut filled = 0usize;
        while filled < out.len() {
            if self.pos < self.leftover.len() {
                let take = (self.leftover.len() - self.pos).min(out.len() - filled);
                out[filled..filled + take]
                    .copy_from_slice(&self.leftover[self.pos..self.pos + take]);
                self.pos += take;
                filled += take;
            } else {
                let count = self.stream.read(&mut out[filled..]).expect("ws read");
                assert!(count > 0, "ws stream closed early");
                filled += count;
            }
        }
    }

    fn read_frame(&mut self) -> (u8, Vec<u8>) {
        let mut head = [0u8; 2];
        self.read_exact(&mut head);
        let opcode = head[0] & 0x0f;
        let masked = head[1] & 0x80 != 0;
        let mut len = u64::from(head[1] & 0x7f);
        if len == 126 {
            let mut ext = [0u8; 2];
            self.read_exact(&mut ext);
            len = u64::from(u16::from_be_bytes(ext));
        } else if len == 127 {
            let mut ext = [0u8; 8];
            self.read_exact(&mut ext);
            len = u64::from_be_bytes(ext);
        }
        let mask_key: [u8; 4] = if masked {
            let mut key = [0u8; 4];
            self.read_exact(&mut key);
            key
        } else {
            [0, 0, 0, 0]
        };
        let mut payload = vec![0u8; len as usize];
        if len > 0 {
            self.read_exact(&mut payload);
        }
        if masked {
            for (index, byte) in payload.iter_mut().enumerate() {
                *byte ^= mask_key[index % 4];
            }
        }
        (opcode, payload)
    }

    fn send_frame(&mut self, opcode: u8, payload: &[u8]) {
        let mask_key = [0x01u8, 0x02, 0x03, 0x04];
        let mut frame = vec![0x80 | opcode];
        #[allow(clippy::cast_possible_truncation)]
        let len_byte = payload.len() as u8;
        if payload.len() < 126 {
            frame.push(0x80 | len_byte);
        } else {
            frame.push(0x80 | 126);
            #[allow(clippy::cast_possible_truncation)]
            frame.extend_from_slice(&(payload.len() as u16).to_be_bytes());
        }
        frame.extend_from_slice(&mask_key);
        for (index, byte) in payload.iter().enumerate() {
            frame.push(byte ^ mask_key[index % 4]);
        }
        self.stream.write_all(&frame).expect("ws write frame");
        let _ = self.stream.flush();
    }

    /// Assert the server closed the connection without sending another frame:
    /// no buffered bytes beyond what was read, then EOF.
    fn expect_eof(&mut self) {
        assert_eq!(
            self.pos,
            self.leftover.len(),
            "unexpected bytes after close: {:?}",
            &self.leftover[self.pos..]
        );
        let mut buffer = [0u8; 64];
        let count = self.stream.read(&mut buffer).expect("ws read after close");
        assert_eq!(count, 0, "revoked socket delivered bytes after close");
    }
}

fn ws_upgrade(addr: &str, path: &str) -> (String, WsClient) {
    let target: std::net::SocketAddr = addr.parse().expect("ws target addr");
    let mut stream =
        TcpStream::connect_timeout(&target, Duration::from_secs(10)).expect("ws connect");
    stream
        .set_read_timeout(Some(Duration::from_secs(10)))
        .expect("ws read timeout");
    let request = format!(
        "GET {path} HTTP/1.1\r\nHost: localhost\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n"
    );
    stream
        .write_all(request.as_bytes())
        .expect("ws write upgrade");
    let mut data: Vec<u8> = Vec::new();
    let mut buffer = [0u8; 4096];
    let head_end = loop {
        if let Some(pos) = data.windows(4).position(|w| w == b"\r\n\r\n") {
            break pos + 4;
        }
        let count = stream.read(&mut buffer).expect("ws read head");
        assert!(count > 0, "ws closed before handshake");
        data.extend_from_slice(&buffer[..count]);
    };
    let head = String::from_utf8_lossy(&data[..head_end]).into_owned();
    let leftover = data.split_off(head_end);
    (
        head,
        WsClient {
            stream,
            leftover,
            pos: 0,
        },
    )
}

#[test]
fn websocket_ticket_upgrade_ping_pong_and_single_use() {
    let dir = tempfile::tempdir().expect("tempdir");
    let root = dir.path().join("host-root");
    let running = spawn_hostd(&root, &["--exit-on-stdin-eof", "--mint-pairing-token"]);
    let addr = format!("127.0.0.1:{}", running.port);
    let pairing = running.ready["pairingToken"]
        .as_str()
        .expect("minted pairing token")
        .to_owned();
    let grant = exchange_pairing(&addr, &pairing);
    let access = grant["accessToken"].as_str().expect("access").to_owned();

    let (status, body) = http_json(
        &addr,
        "POST",
        "/api/auth/websocket-ticket",
        Some(&access),
        None,
    );
    assert_eq!(status, 200, "{body}");
    let ticket = body["ticket"].as_str().expect("ticket").to_owned();
    assert!(ticket.starts_with("lc_ws_"), "{ticket}");

    let (head, mut client) = ws_upgrade(&addr, &format!("/ws?ticket={ticket}"));
    assert!(head.starts_with("HTTP/1.1 101"), "{head}");
    assert!(
        head.contains("Sec-WebSocket-Accept: s3pPLMBiTxaQ9kYGzzhZRbK+xOo="),
        "{head}"
    );

    let (opcode, payload) = client.read_frame();
    assert_eq!(opcode, 1);
    let ready: Value = serde_json::from_slice(&payload).expect("ready frame JSON");
    assert_eq!(ready["type"], json!("ready"));
    assert_eq!(ready["seq"], json!(0));
    assert!(
        ready["epoch"]
            .as_str()
            .is_some_and(|epoch| !epoch.is_empty()),
        "{ready}"
    );

    client.send_frame(1, br#"{"type":"ping","id":"app-1","sentAt":7}"#);
    let (opcode, payload) = client.read_frame();
    assert_eq!(opcode, 1);
    let pong: Value = serde_json::from_slice(&payload).expect("pong frame JSON");
    assert_eq!(pong["type"], json!("pong"));
    assert_eq!(pong["id"], json!("app-1"));
    assert_eq!(pong["sentAt"], json!(7));
    assert!(pong["receivedAt"].is_u64(), "{pong}");

    // WS Ping control frame gets a Pong echo with the same payload.
    client.send_frame(9, b"hi");
    let (opcode, payload) = client.read_frame();
    assert_eq!(opcode, 10);
    assert_eq!(payload, b"hi");

    client.send_frame(8, b"");
    let (opcode, _) = client.read_frame();
    assert_eq!(opcode, 8);
    drop(client);

    // The ticket was single-use: a second upgrade with it is refused.
    let (status, _head, body_text) = http_raw(
        &addr,
        "GET",
        &format!("/ws?ticket={ticket}"),
        &[
            ("Upgrade", "websocket"),
            ("Connection", "Upgrade"),
            ("Sec-WebSocket-Key", "dGhlIHNhbXBsZSBub25jZQ=="),
            ("Sec-WebSocket-Version", "13"),
        ],
        None,
    );
    assert_eq!(status, 401, "{body_text}");
    assert!(
        body_text.contains("invalid_websocket_ticket"),
        "{body_text}"
    );

    stop_on_stdin_eof(running);
}

#[test]
fn static_web_serves_assets_spa_fallback_and_blocks_traversal() {
    let dir = tempfile::tempdir().expect("tempdir");
    let web_root = dir.path().join("web");
    std::fs::create_dir_all(web_root.join("assets")).expect("web assets dir");
    std::fs::create_dir_all(web_root.join("icons")).expect("web icons dir");
    std::fs::write(web_root.join("index.html"), "<html>app-shell</html>").expect("index");
    std::fs::write(web_root.join("assets/app.js"), "console.log('app');").expect("app.js");
    std::fs::write(web_root.join("manifest.webmanifest"), "{\"name\":\"x\"}").expect("manifest");
    std::fs::write(web_root.join("service-worker.js"), "// worker").expect("worker");
    std::fs::write(web_root.join("app-icon.svg"), "<svg/>").expect("icon");
    // A secret outside the web root that traversal must never reach.
    std::fs::write(dir.path().join("secret.txt"), "top-secret").expect("secret");

    let root = dir.path().join("host-root");
    let running = spawn_hostd(
        &root,
        &[
            "--exit-on-stdin-eof",
            "--web-root",
            web_root.to_string_lossy().as_ref(),
        ],
    );
    let addr = format!("127.0.0.1:{}", running.port);

    let (status, head, body) = http_raw(&addr, "GET", "/", &[], None);
    assert_eq!(status, 200, "{body}");
    assert!(head.to_ascii_lowercase().contains("text/html"), "{head}");
    assert!(
        head.to_ascii_lowercase()
            .contains("x-content-type-options: nosniff"),
        "{head}"
    );
    assert!(body.contains("app-shell"), "{body}");

    let (status, head, body) = http_raw(&addr, "GET", "/index.html", &[], None);
    assert_eq!(status, 200);
    assert!(body.contains("app-shell"), "{body}");
    let _ = head;

    let (status, head, body) = http_raw(&addr, "GET", "/assets/app.js", &[], None);
    assert_eq!(status, 200, "{body}");
    assert!(head.to_ascii_lowercase().contains("javascript"), "{head}");
    assert!(body.contains("console.log"), "{body}");
    // GET Content-Length is the length of the bytes actually sent.
    let declared_length = head
        .lines()
        .find_map(|line| {
            let (name, value) = line.split_once(':')?;
            name.eq_ignore_ascii_case("content-length")
                .then(|| value.trim().parse::<usize>().expect("content length"))
        })
        .expect("content-length header");
    assert_eq!(declared_length, body.len(), "{head}");

    let (status, _head, body) = http_raw(&addr, "GET", "/manifest.webmanifest", &[], None);
    assert_eq!(status, 200);
    assert!(body.contains("\"name\""), "{body}");

    // SPA fallback: deep links serve the shell, never API errors.
    let (status, _head, body) = http_raw(&addr, "GET", "/threads/123", &[], None);
    assert_eq!(status, 200, "{body}");
    assert!(body.contains("app-shell"), "{body}");

    // HEAD answers headers only.
    let (status, head, body) = http_raw(&addr, "HEAD", "/", &[], None);
    assert_eq!(status, 200);
    assert!(
        head.to_ascii_lowercase().contains("content-length:"),
        "{head}"
    );
    assert!(body.is_empty(), "{body}");

    // Path traversal (raw and percent-encoded) is refused and never leaks.
    for path in [
        "/../secret.txt",
        "/%2e%2e/secret.txt",
        "/assets/../../secret.txt",
    ] {
        let (status, _head, body) = http_raw(&addr, "GET", path, &[], None);
        assert!(
            status == 403 || status == 404,
            "{path} returned {status}: {body}"
        );
        assert!(!body.contains("top-secret"), "{path} leaked: {body}");
    }

    // Reserved namespaces are never answered with the app shell.
    let (status, body) = http_json(&addr, "GET", "/api/projects", None, None);
    assert_eq!(status, 401, "{body}");

    // Trailing slashes name the same reserved namespaces, so the SPA fallback
    // must not answer them either.
    let (status, body) = http_json(&addr, "GET", "/healthz/", None, None);
    assert_eq!(status, 200, "{body}");
    assert_eq!(body, json!({ "ok": true }));
    let (status, body) = http_json(&addr, "GET", "/metrics/", None, None);
    assert_eq!(status, 200, "{body}");
    assert_eq!(
        body["ownerGeneration"], running.ready["ownerGeneration"],
        "{body}"
    );
    let (status, body) = http_json(&addr, "GET", "/ws/", None, None);
    assert_eq!(status, 400, "{body}");
    assert_eq!(body["error"]["code"], json!("invalid_websocket_upgrade"));
    assert!(!body.to_string().contains("app-shell"), "{body}");

    // The public environment descriptor is never answered with the shell.
    let (status, body) = http_json(
        &addr,
        "GET",
        "/.well-known/poracode/environment",
        None,
        None,
    );
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["protocolVersion"], 17, "{body}");
    assert!(!body.to_string().contains("app-shell"), "{body}");

    stop_on_stdin_eof(running);
}

// ── Remote-v3 parity: descriptor, paged history, notes, settings, WS replay ──

/// Extend the seeded database with runtime items, completed turns, a
/// schedule, and a PR watch for the parity endpoints.
fn seed_history_database(root: &Path) {
    seed_host_database(root);
    let db = poracode_hostd::db::EmbeddedDb::open(&root.join("state.sqlite")).expect("seed open");
    db.execute_op(
        "replace_thread_runtime_items",
        &json!({
            "threadId": "t-seed",
            "items": [
                {"id": "item-0", "type": "user_message", "state": "completed", "payload": {"content": [{"kind": "text", "text": "First prompt"}]}},
                {"id": "item-1", "type": "assistant_message", "state": "completed", "payload": {"content": [{"kind": "text", "text": "Reply one"}]}},
                {"id": "item-2", "type": "user_message", "state": "completed", "payload": {"content": [{"kind": "text", "text": "Second prompt"}]}},
                {"id": "item-3", "type": "assistant_message", "state": "completed", "payload": {"content": [{"kind": "text", "text": "Reply two"}]}},
                {"id": "item-4", "type": "user_message", "state": "completed", "payload": {"content": [{"kind": "text", "text": "Third prompt"}]}}
            ]
        }),
    )
    .expect("seed runtime items");
    db.execute_op(
        "replace_thread_completed_turns",
        &json!({
            "threadId": "t-seed",
            "turns": [
                {"startedAt": "2026-01-01T00:00:00.000Z", "endedAt": "2026-01-01T00:01:00.000Z", "anchorItemId": "item-1"},
                {"startedAt": "2026-01-01T00:02:00.000Z", "endedAt": "2026-01-01T00:03:00.000Z", "anchorItemId": "item-3"},
                {"startedAt": "2026-01-01T00:04:00.000Z", "endedAt": "2026-01-01T00:05:00.000Z", "anchorItemId": "item-4"}
            ]
        }),
    )
    .expect("seed completed turns");
    db.execute_op(
        "upsert_schedule",
        &json!({
            "task": {"id": "sched-1", "name": "Nightly", "prompt": "Run checks", "agentKind": "claude", "config": {}, "recurrence": {}, "enabled": true, "projectId": "p-seed", "createdAt": "2026-01-01T00:00:00.000Z", "updatedAt": "2026-01-01T00:00:00.000Z"}
        }),
    )
    .expect("seed schedule");
    db.execute_op(
        "upsert_pr_watch",
        &json!({
            "watch": {"projectId": "p-seed", "prNumber": 42, "headBranch": "feat/test", "agentKind": "claude"}
        }),
    )
    .expect("seed pr watch");
    db.clean_shutdown();
}

fn mint_access(addr: &str, running: &RunningHostd) -> String {
    let pairing = running.ready["pairingToken"]
        .as_str()
        .expect("minted pairing token")
        .to_owned();
    exchange_pairing(addr, &pairing)["accessToken"]
        .as_str()
        .expect("access token")
        .to_owned()
}

/// Connect a WS client with a fresh ticket; returns the client and its
/// parsed `ready` frame.
fn ws_connect(addr: &str, access: &str, suffix: &str) -> (WsClient, Value) {
    let (status, body) = http_json(
        addr,
        "POST",
        "/api/auth/websocket-ticket",
        Some(access),
        None,
    );
    assert_eq!(status, 200, "{body}");
    let ticket = body["ticket"].as_str().expect("ticket").to_owned();
    let (head, mut client) = ws_upgrade(addr, &format!("/ws?ticket={ticket}{suffix}"));
    assert!(head.starts_with("HTTP/1.1 101"), "{head}");
    let (opcode, payload) = client.read_frame();
    assert_eq!(opcode, 1);
    let ready: Value = serde_json::from_slice(&payload).expect("ready frame JSON");
    assert_eq!(ready["type"], json!("ready"), "{ready}");
    (client, ready)
}

fn read_ws_json(client: &mut WsClient) -> Value {
    let (opcode, payload) = client.read_frame();
    assert_eq!(opcode, 1);
    serde_json::from_slice(&payload).expect("ws frame JSON")
}

#[test]
fn environment_descriptor_is_public_and_advertises_hostd_capabilities() {
    let dir = tempfile::tempdir().expect("tempdir");
    let root = dir.path().join("host-root");
    let running = spawn_hostd(&root, &["--exit-on-stdin-eof"]);
    let addr = format!("127.0.0.1:{}", running.port);

    // No bearer: the descriptor is public, unlike every /api/* route.
    let (status, body) = http_json(
        &addr,
        "GET",
        "/.well-known/poracode/environment",
        None,
        None,
    );
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["protocolVersion"], 17, "{body}");
    assert_eq!(body["kind"], json!("poracode-hostd"), "{body}");
    assert_eq!(body["runtime"], json!("poracode-hostd"), "{body}");
    assert_eq!(body["hostMode"], json!("helper"), "{body}");
    assert_eq!(body["platform"], json!(platform_name()), "{body}");
    assert_eq!(
        body["appVersion"],
        json!(env!("CARGO_PKG_VERSION")),
        "{body}"
    );
    // Canonical descriptor shape: `capabilities` is an object map (the
    // remoteEnvironmentDescriptorSchema shape), never a string array; the
    // hostd `--hello` capability strings ride under `hostdCapabilities`.
    assert!(body["capabilities"].is_object(), "{body}");
    let capabilities = body["hostdCapabilities"]
        .as_array()
        .expect("hostdCapabilities");
    for expected in ["remote-env-v1", "remote-ws-replay-v1", "remote-ws-v1"] {
        assert!(
            capabilities.iter().any(|cap| cap == expected),
            "{expected} missing from {capabilities:?}"
        );
    }
    assert!(
        body["desktopId"].as_str().is_some_and(|id| !id.is_empty()),
        "{body}"
    );
    assert!(
        body["auth"]["scopes"]
            .as_array()
            .expect("scopes")
            .iter()
            .any(|scope| scope == "session:read"),
        "{body}"
    );
    assert!(
        body["endpoints"]["httpBaseUrl"]
            .as_str()
            .expect("httpBaseUrl")
            .contains(&running.port.to_string()),
        "{body}"
    );
    assert!(
        body["endpoints"]["wsBaseUrl"]
            .as_str()
            .expect("wsBaseUrl")
            .starts_with("ws://"),
        "{body}"
    );

    stop_on_stdin_eof(running);
}

#[test]
fn environment_desktop_id_persists_across_restarts() {
    let dir = tempfile::tempdir().expect("tempdir");
    let root = dir.path().join("host-root");

    let first = spawn_hostd(&root, &["--exit-on-stdin-eof"]);
    let addr = format!("127.0.0.1:{}", first.port);
    let (status, body) = http_json(
        &addr,
        "GET",
        "/.well-known/poracode/environment",
        None,
        None,
    );
    assert_eq!(status, 200, "{body}");
    let desktop_id = body["desktopId"].as_str().expect("desktopId").to_owned();
    let first_generation = first.ready["ownerGeneration"]
        .as_str()
        .expect("owner generation")
        .to_owned();
    assert_ne!(
        desktop_id, first_generation,
        "identity must not be the owner generation: {body}"
    );
    // The identity file landed in the data root with the canonical shape.
    let identity: Value = serde_json::from_str(
        &std::fs::read_to_string(root.join("remote-access-identity.json")).expect("identity file"),
    )
    .expect("identity JSON");
    assert_eq!(identity["desktopId"], json!(desktop_id), "{identity}");
    stop_on_stdin_eof(first);

    // A fresh process (new owner generation) reuses the persisted identity.
    let second = spawn_hostd(&root, &["--exit-on-stdin-eof"]);
    let addr = format!("127.0.0.1:{}", second.port);
    let (status, body) = http_json(
        &addr,
        "GET",
        "/.well-known/poracode/environment",
        None,
        None,
    );
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["desktopId"], json!(desktop_id), "{body}");
    assert_ne!(
        body["desktopId"], second.ready["ownerGeneration"],
        "desktopId must stay the persisted identity: {body}"
    );
    stop_on_stdin_eof(second);
}

#[test]
fn paged_history_prompts_turns_notes_schedules_and_pr_watches() {
    let dir = tempfile::tempdir().expect("tempdir");
    let root = dir.path().join("host-root");
    seed_history_database(&root);
    let running = spawn_hostd(&root, &["--exit-on-stdin-eof", "--mint-pairing-token"]);
    let addr = format!("127.0.0.1:{}", running.port);
    let access = mint_access(&addr, &running);

    // Newest page first (ascending within the page), then walk backwards.
    let (status, page) = http_json(
        &addr,
        "GET",
        "/api/threads/t-seed/history/items?limit=2",
        Some(&access),
        None,
    );
    assert_eq!(status, 200, "{page}");
    let ids: Vec<&str> = page["items"]
        .as_array()
        .expect("items")
        .iter()
        .map(|item| item["id"].as_str().expect("item id"))
        .collect();
    assert_eq!(ids, vec!["item-3", "item-4"], "{page}");
    assert_eq!(page["hasMore"], json!(true), "{page}");
    assert_eq!(page["nextCursor"], json!(3), "{page}");

    let (status, page) = http_json(
        &addr,
        "GET",
        "/api/threads/t-seed/history/items?limit=2&beforeSeq=3",
        Some(&access),
        None,
    );
    assert_eq!(status, 200, "{page}");
    let ids: Vec<&str> = page["items"]
        .as_array()
        .expect("items")
        .iter()
        .map(|item| item["id"].as_str().expect("item id"))
        .collect();
    assert_eq!(ids, vec!["item-1", "item-2"], "{page}");
    assert_eq!(page["nextCursor"], json!(1), "{page}");

    let (status, page) = http_json(
        &addr,
        "GET",
        "/api/threads/t-seed/history/items?limit=2&beforeSeq=1",
        Some(&access),
        None,
    );
    assert_eq!(status, 200, "{page}");
    assert_eq!(page["items"].as_array().expect("items").len(), 1, "{page}");
    assert_eq!(page["hasMore"], json!(false), "{page}");
    assert_eq!(page["nextCursor"], Value::Null, "{page}");

    // Single item via both the task singular route and the canonical plural.
    for path in [
        "/api/threads/t-seed/history/item/item-2",
        "/api/threads/t-seed/history/items/item-2",
    ] {
        let (status, body) = http_json(&addr, "GET", path, Some(&access), None);
        assert_eq!(status, 200, "{path}: {body}");
        assert_eq!(body["item"]["id"], json!("item-2"), "{path}: {body}");
        assert_eq!(body["position"], json!(2), "{path}: {body}");
    }
    let (status, body) = http_json(
        &addr,
        "GET",
        "/api/threads/t-seed/history/item/nope",
        Some(&access),
        None,
    );
    assert_eq!(status, 404, "{body}");
    let (status, _) = http_json(
        &addr,
        "GET",
        "/api/threads/missing/history/items?limit=2",
        Some(&access),
        None,
    );
    assert_eq!(status, 404);

    // Prompt index: user messages only, transcript order.
    let (status, body) = http_json(
        &addr,
        "GET",
        "/api/threads/t-seed/history/prompts",
        Some(&access),
        None,
    );
    assert_eq!(status, 200, "{body}");
    let texts: Vec<&str> = body["prompts"]
        .as_array()
        .expect("prompts")
        .iter()
        .map(|prompt| prompt["text"].as_str().expect("prompt text"))
        .collect();
    assert_eq!(
        texts,
        vec!["First prompt", "Second prompt", "Third prompt"],
        "{body}"
    );
    assert_eq!(body["truncated"], json!(false), "{body}");
    let (status, _) = http_json(
        &addr,
        "GET",
        "/api/threads/missing/history/prompts",
        Some(&access),
        None,
    );
    assert_eq!(status, 404);

    // Paged completed turns, newest page first.
    let (status, body) = http_json(
        &addr,
        "GET",
        "/api/threads/t-seed/history/turns?limit=2",
        Some(&access),
        None,
    );
    assert_eq!(status, 200, "{body}");
    let idxs: Vec<i64> = body["turns"]
        .as_array()
        .expect("turns")
        .iter()
        .map(|turn| turn["idx"].as_i64().expect("turn idx"))
        .collect();
    assert_eq!(idxs, vec![1, 2], "{body}");
    assert_eq!(body["nextCursor"], json!(1), "{body}");
    let (status, body) = http_json(
        &addr,
        "GET",
        "/api/threads/t-seed/history/turns?limit=2&beforeTurnId=1",
        Some(&access),
        None,
    );
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["turns"].as_array().expect("turns").len(), 1, "{body}");
    assert_eq!(body["hasMore"], json!(false), "{body}");

    // Notes: empty document, then a PUT round-trip.
    let (status, body) = http_json(
        &addr,
        "GET",
        "/api/projects/p-seed/notes",
        Some(&access),
        None,
    );
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["notes"]["todos"], json!([]), "{body}");
    let (status, body) = http_json(
        &addr,
        "PUT",
        "/api/projects/p-seed/notes",
        Some(&access),
        Some(json!({
            "doc": {"text": "hello notes"},
            "todos": [{"text": "ship it"}],
            "updatedAt": "2026-01-02T00:00:00.000Z"
        })),
    );
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["notes"]["doc"]["text"], json!("hello notes"), "{body}");
    let (status, body) = http_json(
        &addr,
        "GET",
        "/api/projects/p-seed/notes",
        Some(&access),
        None,
    );
    assert_eq!(status, 200, "{body}");
    assert_eq!(
        body["notes"]["todos"][0]["text"],
        json!("ship it"),
        "{body}"
    );

    // Canonical guarded write: { baseRevision, replacement: { doc, todos } }.
    let revision = body["notes"]["revision"]
        .as_str()
        .expect("notes revision")
        .to_owned();
    let guarded = json!({
        "projectId": "p-seed",
        "baseRevision": revision,
        "replacement": {"doc": {"text": "guarded doc"}, "todos": [{"text": "guarded todo"}]}
    });
    let (status, body) = http_json(
        &addr,
        "PUT",
        "/api/projects/p-seed/notes",
        Some(&access),
        Some(guarded.clone()),
    );
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["notes"]["doc"]["text"], json!("guarded doc"), "{body}");
    assert_eq!(
        body["notes"]["todos"][0]["text"],
        json!("guarded todo"),
        "{body}"
    );

    // Replaying the same guarded write now carries a stale baseRevision: 409.
    let (status, body) = http_json(
        &addr,
        "PUT",
        "/api/projects/p-seed/notes",
        Some(&access),
        Some(guarded),
    );
    assert_eq!(status, 409, "{body}");
    assert_eq!(
        body["error"]["code"],
        json!("project_notes_conflict"),
        "{body}"
    );

    // An unrecognized body is refused instead of erasing the notes.
    let (status, body) = http_json(
        &addr,
        "PUT",
        "/api/projects/p-seed/notes",
        Some(&access),
        Some(json!({ "bogus": true })),
    );
    assert_eq!(status, 400, "{body}");
    assert_eq!(body["error"]["code"], json!("invalid_request"), "{body}");
    let (status, body) = http_json(
        &addr,
        "GET",
        "/api/projects/p-seed/notes",
        Some(&access),
        None,
    );
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["notes"]["doc"]["text"], json!("guarded doc"), "{body}");

    // Schedules and PR watches are plain SQLite reads.
    let (status, body) = http_json(&addr, "GET", "/api/schedules", Some(&access), None);
    assert_eq!(status, 200, "{body}");
    assert!(
        body["schedules"]
            .as_array()
            .expect("schedules")
            .iter()
            .any(|task| task["id"] == "sched-1" && task["name"] == "Nightly"),
        "{body}"
    );
    let (status, body) = http_json(&addr, "GET", "/api/pr-watches", Some(&access), None);
    assert_eq!(status, 200, "{body}");
    assert!(
        body["prWatches"]
            .as_array()
            .expect("prWatches")
            .iter()
            .any(|watch| watch["prNumber"] == 42 || watch["pr_number"] == 42),
        "{body}"
    );

    stop_on_stdin_eof(running);
}

#[test]
fn settings_put_cas_secret_rejection_and_live_ws_broadcast() {
    let dir = tempfile::tempdir().expect("tempdir");
    let root = dir.path().join("host-root");
    seed_host_database(&root);
    let running = spawn_hostd(&root, &["--exit-on-stdin-eof", "--mint-pairing-token"]);
    let addr = format!("127.0.0.1:{}", running.port);
    let access = mint_access(&addr, &running);

    let (mut ws, ready) = ws_connect(&addr, &access, "");
    assert_eq!(ready["seq"], json!(0), "{ready}");

    // Unversioned PUT merges and broadcasts settings-updated live.
    let (status, body) = http_json(
        &addr,
        "PUT",
        "/api/settings",
        Some(&access),
        Some(json!({ "theme": "light" })),
    );
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["version"], json!(1), "{body}");
    assert_eq!(body["settings"]["theme"], json!("light"), "{body}");
    let frame = read_ws_json(&mut ws);
    assert_eq!(frame["type"], json!("event"), "{frame}");
    assert_eq!(frame["event"]["type"], json!("settings-updated"), "{frame}");
    assert_eq!(frame["event"]["version"], json!(1), "{frame}");

    // Stale expectedVersion is a 409 conflict and writes nothing.
    let (status, body) = http_json(
        &addr,
        "PUT",
        "/api/settings",
        Some(&access),
        Some(json!({ "theme": "dark", "expectedVersion": 0 })),
    );
    assert_eq!(status, 409, "{body}");
    assert_eq!(body["error"]["code"], json!("settings_conflict"), "{body}");

    // Matching expectedVersion succeeds and advances the version.
    let (status, body) = http_json(
        &addr,
        "PUT",
        "/api/settings",
        Some(&access),
        Some(json!({ "fontSize": 14, "expectedVersion": 1 })),
    );
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["version"], json!(2), "{body}");
    assert_eq!(body["settings"]["theme"], json!("light"), "{body}");
    assert_eq!(body["settings"]["fontSize"], json!(14), "{body}");
    // Drain the second live broadcast before the ping/pong exchange below.
    let frame = read_ws_json(&mut ws);
    assert_eq!(frame["event"]["version"], json!(2), "{frame}");

    // Secret-bearing keys are refused at any depth.
    for patch in [
        json!({ "providerConfigs": {"evil": true} }),
        json!({ "agentSettings": {"grok": {"sdkApiKey": "sk-nope"}} }),
    ] {
        let (status, body) = http_json(&addr, "PUT", "/api/settings", Some(&access), Some(patch));
        assert_eq!(status, 400, "{body}");
        assert_eq!(
            body["error"]["code"],
            json!("forbidden_setting_key"),
            "{body}"
        );
    }

    // Malformed expectedVersion values are refused (400), never silently
    // treated as "no CAS expectation".
    for malformed in [
        json!({ "theme": "x", "expectedVersion": "soon" }),
        json!({ "theme": "x", "expectedVersion": true }),
        json!({ "theme": "x", "expectedVersion": 1.5 }),
        json!({ "theme": "x", "expectedVersion": -1 }),
        json!({ "theme": "x", "expectedVersion": [2] }),
    ] {
        let (status, body) = http_json(
            &addr,
            "PUT",
            "/api/settings",
            Some(&access),
            Some(malformed),
        );
        assert_eq!(status, 400, "{body}");
        assert_eq!(body["error"]["code"], json!("invalid_settings"), "{body}");
    }

    // Interest frames are accepted and recorded; the socket stays live.
    ws.send_frame(
        1,
        br#"{"type":"thread-item-interests","threadIds":["t-seed"]}"#,
    );
    ws.send_frame(
        1,
        br#"{"type":"git-state-interests","interests":[{"threadId":"t-seed"}]}"#,
    );
    ws.send_frame(1, br#"{"type":"ping"}"#);
    let pong = read_ws_json(&mut ws);
    assert_eq!(pong["type"], json!("pong"), "{pong}");
    ws.send_frame(8, b"");
    let _ = ws.read_frame();

    // The merged settings (and hidden version) survive a GET.
    let (status, body) = http_json(&addr, "GET", "/api/settings", Some(&access), None);
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["version"], json!(2), "{body}");
    assert_eq!(
        body["settings"]["shared-settings"]["theme"],
        json!("light"),
        "{body}"
    );
    assert_eq!(
        body["settings"]["shared-settings"]["fontSize"],
        json!(14),
        "{body}"
    );
    assert!(
        body["settings"].get("shared-settings-version").is_none(),
        "{body}"
    );

    stop_on_stdin_eof(running);
}

#[test]
fn v1_stateful_mutations_round_trip_and_broadcast_ws_events() {
    let dir = tempfile::tempdir().expect("tempdir");
    let root = dir.path().join("host-root");
    seed_host_database(&root);
    let running = spawn_hostd(&root, &["--exit-on-stdin-eof", "--mint-pairing-token"]);
    let addr = format!("127.0.0.1:{}", running.port);
    let access = mint_access(&addr, &running);

    // No bearer: every v1 mutation route is authenticated.
    let (status, body) = http_json(
        &addr,
        "POST",
        "/api/v1/schedules",
        None,
        Some(json!({"task": {"id": "unauthorized"}})),
    );
    assert_eq!(status, 401, "{body}");

    let (mut ws, ready) = ws_connect(&addr, &access, "");
    assert_eq!(ready["seq"], json!(0), "{ready}");

    // Legacy one-shot notes write dispatches `set_project_notes`.
    let (status, body) = http_json(
        &addr,
        "PUT",
        "/api/v1/projects/p-seed/notes",
        Some(&access),
        Some(json!({
            "notes": {"doc": {"text": "v1 notes"}, "todos": [{"text": "todo"}]},
            "updatedAt": "2026-01-02T00:00:00.000Z"
        })),
    );
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["notes"]["doc"]["text"], json!("v1 notes"), "{body}");
    let event = read_ws_json(&mut ws);
    assert_eq!(event["type"], json!("event"), "{event}");
    assert_eq!(
        event["event"]["type"],
        json!("project-notes-updated"),
        "{event}"
    );
    assert_eq!(
        event["event"]["notes"]["doc"]["text"],
        json!("v1 notes"),
        "{event}"
    );

    // A second unguarded write is the writer op's last-writer-wins path for a
    // row without a revision, and it broadcasts the new notes.
    let (status, body) = http_json(
        &addr,
        "PUT",
        "/api/v1/projects/p-seed/notes",
        Some(&access),
        Some(json!({"notes": {"doc": {"text": "overwrite"}, "todos": []}})),
    );
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["notes"]["doc"]["text"], json!("overwrite"), "{body}");
    let event = read_ws_json(&mut ws);
    assert_eq!(
        event["event"]["notes"]["doc"]["text"],
        json!("overwrite"),
        "{event}"
    );

    // Canonical guarded write dispatches `compare_and_set_project_notes`.
    let (status, body) = http_json(
        &addr,
        "GET",
        "/api/projects/p-seed/notes",
        Some(&access),
        None,
    );
    assert_eq!(status, 200, "{body}");
    let revision = body["notes"]["revision"]
        .as_str()
        .expect("notes revision")
        .to_owned();
    let guarded = json!({
        "baseRevision": revision,
        "replacement": {"doc": {"text": "v1 guarded"}, "todos": [{"text": "guarded todo"}]}
    });
    let (status, body) = http_json(
        &addr,
        "PUT",
        "/api/v1/projects/p-seed/notes",
        Some(&access),
        Some(guarded.clone()),
    );
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["notes"]["doc"]["text"], json!("v1 guarded"), "{body}");
    let event = read_ws_json(&mut ws);
    assert_eq!(
        event["event"]["type"],
        json!("project-notes-updated"),
        "{event}"
    );
    assert_eq!(
        event["event"]["notes"]["doc"]["text"],
        json!("v1 guarded"),
        "{event}"
    );
    let (status, body) = http_json(
        &addr,
        "PUT",
        "/api/v1/projects/p-seed/notes",
        Some(&access),
        Some(guarded),
    );
    assert_eq!(status, 409, "{body}");
    let (status, body) = http_json(
        &addr,
        "PUT",
        "/api/v1/projects/missing/notes",
        Some(&access),
        Some(json!({"doc": {"text": "x"}, "todos": []})),
    );
    assert_eq!(status, 404, "{body}");

    // Schedule upsert -> live event -> visible in the read surface.
    let task = json!({
        "id": "sched-v1",
        "name": "V1 Nightly",
        "prompt": "Run v1 checks",
        "agentKind": "claude",
        "config": {},
        "recurrence": {},
        "enabled": true,
        "projectId": "p-seed",
        "createdAt": "2026-01-03T00:00:00.000Z",
        "updatedAt": "2026-01-03T00:00:00.000Z"
    });
    let (status, body) = http_json(
        &addr,
        "POST",
        "/api/v1/schedules",
        Some(&access),
        Some(json!({"task": task})),
    );
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["schedule"]["id"], json!("sched-v1"), "{body}");
    assert_eq!(body["schedule"]["name"], json!("V1 Nightly"), "{body}");
    let event = read_ws_json(&mut ws);
    assert_eq!(
        event["event"]["type"],
        json!("schedule-upserted"),
        "{event}"
    );
    assert_eq!(
        event["event"]["schedule"]["id"],
        json!("sched-v1"),
        "{event}"
    );
    let (status, body) = http_json(&addr, "GET", "/api/schedules", Some(&access), None);
    assert_eq!(status, 200, "{body}");
    assert!(
        body["schedules"]
            .as_array()
            .expect("schedules")
            .iter()
            .any(|row| row["id"] == "sched-v1"),
        "{body}"
    );

    // Delete -> live event -> gone from the read surface.
    let (status, body) = http_json(
        &addr,
        "DELETE",
        "/api/v1/schedules/sched-v1",
        Some(&access),
        None,
    );
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["deleted"], json!(true), "{body}");
    let event = read_ws_json(&mut ws);
    assert_eq!(event["event"]["type"], json!("schedule-deleted"), "{event}");
    assert_eq!(event["event"]["scheduleId"], json!("sched-v1"), "{event}");
    let (status, body) = http_json(&addr, "GET", "/api/schedules", Some(&access), None);
    assert_eq!(status, 200, "{body}");
    assert!(
        body["schedules"]
            .as_array()
            .expect("schedules")
            .iter()
            .all(|row| row["id"] != "sched-v1"),
        "{body}"
    );
    // Idempotent delete: no row, no event, still 200.
    let (status, body) = http_json(
        &addr,
        "DELETE",
        "/api/v1/schedules/sched-v1",
        Some(&access),
        None,
    );
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["deleted"], json!(false), "{body}");
    let (status, body) = http_json(
        &addr,
        "POST",
        "/api/v1/schedules",
        Some(&access),
        Some(json!({"task": {"name": "missing id"}})),
    );
    assert_eq!(status, 400, "{body}");
    assert_eq!(body["error"]["code"], json!("invalid_schedule"), "{body}");

    // PR watch upsert -> live event -> visible; delete by project:number.
    let (status, body) = http_json(
        &addr,
        "POST",
        "/api/v1/pr-watches",
        Some(&access),
        Some(json!({
            "watch": {
                "projectId": "p-seed",
                "prNumber": 7,
                "headBranch": "feat/v1",
                "watchEnabled": true
            }
        })),
    );
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["watch"]["projectId"], json!("p-seed"), "{body}");
    assert_eq!(body["watch"]["prNumber"], json!(7), "{body}");
    let event = read_ws_json(&mut ws);
    assert_eq!(
        event["event"]["type"],
        json!("pr-watch-upserted"),
        "{event}"
    );
    assert_eq!(event["event"]["watch"]["prNumber"], json!(7), "{event}");
    let (status, body) = http_json(&addr, "GET", "/api/pr-watches", Some(&access), None);
    assert_eq!(status, 200, "{body}");
    assert!(
        body["prWatches"]
            .as_array()
            .expect("prWatches")
            .iter()
            .any(|row| row["prNumber"] == 7 || row["pr_number"] == 7),
        "{body}"
    );

    let (status, body) = http_json(
        &addr,
        "DELETE",
        "/api/v1/pr-watches/p-seed:7",
        Some(&access),
        None,
    );
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["deleted"], json!(true), "{body}");
    let event = read_ws_json(&mut ws);
    assert_eq!(event["event"]["type"], json!("pr-watch-deleted"), "{event}");
    assert_eq!(event["event"]["projectId"], json!("p-seed"), "{event}");
    assert_eq!(event["event"]["prNumber"], json!(7), "{event}");
    let (status, body) = http_json(&addr, "GET", "/api/pr-watches", Some(&access), None);
    assert_eq!(status, 200, "{body}");
    assert!(
        body["prWatches"]
            .as_array()
            .expect("prWatches")
            .iter()
            .all(|row| row["prNumber"] != 7 && row["pr_number"] != 7),
        "{body}"
    );
    let (status, body) = http_json(
        &addr,
        "DELETE",
        "/api/v1/pr-watches/not-a-watch",
        Some(&access),
        None,
    );
    assert_eq!(status, 400, "{body}");
    assert_eq!(body["error"]["code"], json!("invalid_pr_watch"), "{body}");

    ws.send_frame(8, b"");
    let _ = ws.read_frame();
    stop_on_stdin_eof(running);
}

#[test]
fn thread_runtime_events_apply_persist_and_broadcast_ws_events() {
    let dir = tempfile::tempdir().expect("tempdir");
    let root = dir.path().join("host-root");
    seed_host_database(&root);
    let running = spawn_hostd(&root, &["--exit-on-stdin-eof", "--mint-pairing-token"]);
    let addr = format!("127.0.0.1:{}", running.port);
    let access = mint_access(&addr, &running);
    let (mut ws, _ready) = ws_connect(&addr, &access, "");

    let events_path = "/api/v1/threads/t-seed/runtime-events";
    // No bearer: the route is authenticated before any state change.
    let (status, body) = http_json(
        &addr,
        "POST",
        events_path,
        None,
        Some(json!({"events": []})),
    );
    assert_eq!(status, 401, "{body}");
    // Malformed batches are rejected without touching the database.
    let (status, body) = http_json(
        &addr,
        "POST",
        events_path,
        Some(&access),
        Some(json!({"events": "not-an-array"})),
    );
    assert_eq!(status, 400, "{body}");
    assert_eq!(
        body["error"]["code"],
        json!("invalid_runtime_events"),
        "{body}"
    );
    let (status, body) = http_json(
        &addr,
        "POST",
        events_path,
        Some(&access),
        Some(json!({"events": [42]})),
    );
    assert_eq!(status, 400, "{body}");
    // An unknown thread is a 404 and publishes nothing.
    let (status, body) = http_json(
        &addr,
        "POST",
        "/api/v1/threads/t-missing/runtime-events",
        Some(&access),
        Some(
            json!({"events": [{"type": "item.started", "itemId": "x", "itemType": "assistant_message"}]}),
        ),
    );
    assert_eq!(status, 404, "{body}");
    assert_eq!(body["error"]["code"], json!("thread_not_found"), "{body}");

    let batch = json!({
        "events": [
            {
                "type": "item.started",
                "itemId": "item-live",
                "itemType": "assistant_message",
                "payload": {"content": [{"kind": "text", "text": "Live reply"}]}
            },
            {"type": "item.completed", "itemId": "item-live"}
        ]
    });
    let (status, body) = http_json(&addr, "POST", events_path, Some(&access), Some(batch));
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["ok"], json!(true), "{body}");
    assert_eq!(body["threadId"], json!("t-seed"), "{body}");
    assert_eq!(body["count"], json!(2), "{body}");
    let event = read_ws_json(&mut ws);
    assert_eq!(event["type"], json!("event"), "{event}");
    assert_eq!(
        event["event"]["type"],
        json!("thread-runtime-events"),
        "{event}"
    );
    assert_eq!(event["event"]["threadId"], json!("t-seed"), "{event}");
    assert_eq!(
        event["event"]["events"]
            .as_array()
            .expect("broadcast events")
            .len(),
        2,
        "{event}"
    );
    assert_eq!(
        event["event"]["events"][0]["itemId"],
        json!("item-live"),
        "{event}"
    );

    // The batch landed in the runtime items read surface as one completed item.
    let (status, body) = http_json(
        &addr,
        "GET",
        "/api/threads/t-seed/items",
        Some(&access),
        None,
    );
    assert_eq!(status, 200, "{body}");
    let item = body["items"]
        .as_array()
        .expect("items")
        .iter()
        .find(|item| item["item_id"] == json!("item-live"))
        .expect("applied runtime item");
    assert_eq!(item["type"], json!("assistant_message"), "{item}");
    assert_eq!(item["state"], json!("completed"), "{item}");
    assert!(
        item["payload"]
            .as_str()
            .expect("payload text")
            .contains("Live reply"),
        "{item}"
    );

    // A follow-up update merges into the same item (the writer op did not
    // replace the thread's runtime items).
    let (status, body) = http_json(
        &addr,
        "POST",
        events_path,
        Some(&access),
        Some(json!({
            "events": [{
                "type": "item.updated",
                "itemId": "item-live",
                "payload": {"content": [{"kind": "text", "text": "Updated reply"}]}
            }]
        })),
    );
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["count"], json!(1), "{body}");
    let event = read_ws_json(&mut ws);
    assert_eq!(
        event["event"]["events"][0]["type"],
        json!("item.updated"),
        "{event}"
    );
    let (status, body) = http_json(
        &addr,
        "GET",
        "/api/threads/t-seed/items",
        Some(&access),
        None,
    );
    assert_eq!(status, 200, "{body}");
    let item = body["items"]
        .as_array()
        .expect("items")
        .iter()
        .find(|item| item["item_id"] == json!("item-live"))
        .expect("updated runtime item");
    assert!(
        item["payload"]
            .as_str()
            .expect("payload text")
            .contains("Updated reply"),
        "{item}"
    );

    // An empty batch is a no-op success (no broadcast to drain).
    let (status, body) = http_json(
        &addr,
        "POST",
        events_path,
        Some(&access),
        Some(json!({"events": []})),
    );
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["count"], json!(0), "{body}");

    ws.send_frame(8, b"");
    let _ = ws.read_frame();
    stop_on_stdin_eof(running);
}

#[test]
fn v1_memory_and_usage_routes_round_trip_and_broadcast_ws_events() {
    let dir = tempfile::tempdir().expect("tempdir");
    let root = dir.path().join("host-root");
    seed_host_database(&root);
    let running = spawn_hostd(&root, &["--exit-on-stdin-eof", "--mint-pairing-token"]);
    let addr = format!("127.0.0.1:{}", running.port);
    let access = mint_access(&addr, &running);

    // No bearer: the memory and usage routes are authenticated.
    for (method, path) in [
        ("GET", "/api/v1/memory/entries"),
        ("GET", "/api/v1/usage/summary"),
        ("POST", "/api/v1/memory/entries"),
        ("DELETE", "/api/v1/memory/entries/m-e2e-old"),
        ("POST", "/api/v1/usage/events"),
    ] {
        let (status, body) = http_json(&addr, method, path, None, Some(json!({})));
        assert_eq!(status, 401, "{method} {path}: {body}");
    }

    let (mut ws, ready) = ws_connect(&addr, &access, "");
    assert_eq!(ready["seq"], json!(0), "{ready}");

    let old_entry = json!({
        "id": "m-e2e-old",
        "scope": "global",
        "projectId": null,
        "repoKey": null,
        "category": "fact",
        "summary": "Older e2e entry",
        "body": "old body",
        "confidence": 0.5,
        "polarity": "positive",
        "quote": null,
        "lockedByUser": false,
        "pinned": false,
        "archived": false,
        "usageCount": 0,
        "lastUsedAt": null,
        "createdAt": "2026-01-01T00:00:00.000Z",
        "updatedAt": "2026-01-01T00:00:00.000Z",
        "source": "manual"
    });
    let (status, body) = http_json(
        &addr,
        "POST",
        "/api/v1/memory/entries",
        Some(&access),
        Some(json!({ "entry": old_entry })),
    );
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["entry"]["id"], json!("m-e2e-old"), "{body}");
    assert_eq!(body["entry"]["summary"], json!("Older e2e entry"), "{body}");
    assert_eq!(body["entry"]["lockedByUser"], json!(0), "{body}");
    let event = read_ws_json(&mut ws);
    assert_eq!(event["type"], json!("event"), "{event}");
    assert_eq!(
        event["event"]["type"],
        json!("memory-entry-upserted"),
        "{event}"
    );
    assert_eq!(event["event"]["entry"]["id"], json!("m-e2e-old"), "{event}");

    // Flat write body, and the newer entry sorts first.
    let (status, body) = http_json(
        &addr,
        "POST",
        "/api/v1/memory/entries",
        Some(&access),
        Some(json!({
            "id": "m-e2e-new",
            "scope": "global",
            "category": "fact",
            "summary": "Newer e2e entry",
            "body": "new body",
            "confidence": 0.9,
            "polarity": "positive",
            "pinned": true,
            "createdAt": "2026-02-01T00:00:00.000Z",
            "updatedAt": "2026-02-01T00:00:00.000Z",
            "source": "manual"
        })),
    );
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["entry"]["id"], json!("m-e2e-new"), "{body}");
    assert_eq!(body["entry"]["pinned"], json!(1), "{body}");
    let event = read_ws_json(&mut ws);
    assert_eq!(
        event["event"]["type"],
        json!("memory-entry-upserted"),
        "{event}"
    );

    let (status, body) = http_json(&addr, "GET", "/api/v1/memory/entries", Some(&access), None);
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["count"], json!(2), "{body}");
    assert_eq!(body["entries"][0]["id"], json!("m-e2e-new"), "{body}");
    assert_eq!(body["entries"][1]["id"], json!("m-e2e-old"), "{body}");

    let (status, body) = http_json(
        &addr,
        "DELETE",
        "/api/v1/memory/entries/m-e2e-new",
        Some(&access),
        None,
    );
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["deleted"], json!(true), "{body}");
    let event = read_ws_json(&mut ws);
    assert_eq!(
        event["event"]["type"],
        json!("memory-entry-deleted"),
        "{event}"
    );
    assert_eq!(event["event"]["entryId"], json!("m-e2e-new"), "{event}");

    let (status, body) = http_json(&addr, "GET", "/api/v1/memory/entries", Some(&access), None);
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["count"], json!(1), "{body}");
    assert_eq!(body["entries"][0]["id"], json!("m-e2e-old"), "{body}");

    // Idempotent delete: no row, no event, still 200. The next WS frame is
    // the usage append below, so no extra frame was broadcast.
    let (status, body) = http_json(
        &addr,
        "DELETE",
        "/api/v1/memory/entries/m-e2e-new",
        Some(&access),
        None,
    );
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["deleted"], json!(false), "{body}");

    let (status, body) = http_json(
        &addr,
        "POST",
        "/api/v1/usage/events",
        Some(&access),
        Some(json!({
            "events": [
                {"ts": 1_700_000_000_000i64, "kind": "turn", "provider": "claude", "value": 1},
                {"ts": 1_700_000_100_000i64, "kind": "tokens_v2", "provider": "claude", "model": "m", "value": 120}
            ]
        })),
    );
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["count"], json!(2), "{body}");
    let event = read_ws_json(&mut ws);
    assert_eq!(
        event["event"]["type"],
        json!("usage-events-appended"),
        "{event}"
    );
    assert_eq!(event["event"]["count"], json!(2), "{event}");

    let (status, body) = http_json(
        &addr,
        "GET",
        "/api/v1/usage/summary?offset=0&todayIndex=20000",
        Some(&access),
        None,
    );
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["offset"], json!(0), "{body}");
    assert_eq!(body["todayIndex"], json!(20000), "{body}");
    assert_eq!(body["coreRollup"]["offset"], json!(0), "{body}");
    assert_eq!(body["coreRollup"]["lastRowId"], json!(2), "{body}");
    assert_eq!(
        body["coreRollup"]["buckets"].as_array().map(Vec::len),
        Some(1),
        "{body}"
    );
    assert!(
        body["coreRollup"]["accountStats"]
            .as_array()
            .expect("account stats")
            .iter()
            .any(|row| row[0] == "claude" && row[1]["count"] == 2),
        "{body}"
    );
    assert_eq!(
        body["tokenRollup"]["scanTodayIndex"],
        json!(20000),
        "{body}"
    );
    assert_eq!(body["tokenRollup"]["lastRowId"], json!(2), "{body}");

    ws.send_frame(8, b"");
    let _ = ws.read_frame();
    stop_on_stdin_eof(running);
}

#[test]
fn v1_project_thread_crud_and_agent_event_ingress_broadcast_ws_events() {
    let dir = tempfile::tempdir().expect("tempdir");
    let root = dir.path().join("host-root");
    let running = spawn_hostd(
        &root,
        &[
            "--exit-on-stdin-eof",
            "--mint-pairing-token",
            "--hook-ingress",
            "--hook-secret",
            "e2e-hook-secret",
        ],
    );
    let addr = format!("127.0.0.1:{}", running.port);
    let ingress = &running.ready["hookIngress"];
    assert_eq!(
        ingress["url"],
        json!(format!("http://127.0.0.1:{}/v1/agent-event", running.port)),
        "{ingress}"
    );
    assert_eq!(ingress["protocolVersion"], json!(1), "{ingress}");
    assert!(
        ingress.get("secret").is_none(),
        "an explicit secret is never echoed: {ingress}"
    );
    let access = mint_access(&addr, &running);

    // Every project/thread mutation route requires a bearer.
    let (status, body) = http_json(
        &addr,
        "POST",
        "/api/v1/projects",
        None,
        Some(json!({"project": {"id": "unauthorized"}})),
    );
    assert_eq!(status, 401, "{body}");

    let (mut ws, ready) = ws_connect(&addr, &access, "");
    assert_eq!(ready["seq"], json!(0), "{ready}");

    let project = json!({
        "id": "p-crud",
        "name": "CRUD Project",
        "location": {"kind": "posix", "path": "/tmp/crud"},
        "createdAt": "2026-02-01T00:00:00.000Z"
    });
    let (status, body) = http_json(
        &addr,
        "POST",
        "/api/v1/projects",
        Some(&access),
        Some(json!({"project": project, "sortOrder": 0})),
    );
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["project"]["id"], json!("p-crud"), "{body}");
    assert_eq!(body["project"]["name"], json!("CRUD Project"), "{body}");
    let event = read_ws_json(&mut ws);
    assert_eq!(event["event"]["type"], json!("project-upserted"), "{event}");
    assert_eq!(event["event"]["project"]["id"], json!("p-crud"), "{event}");
    let (status, body) = http_json(&addr, "GET", "/api/projects", Some(&access), None);
    assert_eq!(status, 200, "{body}");
    assert!(
        body["projects"]
            .as_array()
            .expect("projects")
            .iter()
            .any(|row| row["id"] == "p-crud"),
        "{body}"
    );

    let thread = json!({
        "id": "t-crud",
        "projectId": "p-crud",
        "title": "CRUD Thread",
        "agentKind": "claude",
        "config": {"model": "m"},
        "status": "inactive",
        "attention": "none",
        "createdAt": "2026-02-01T00:00:00.000Z",
        "updatedAt": "2026-02-01T00:00:00.000Z"
    });
    let (status, body) = http_json(
        &addr,
        "POST",
        "/api/v1/threads",
        Some(&access),
        Some(json!({"thread": thread})),
    );
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["thread"]["id"], json!("t-crud"), "{body}");
    let event = read_ws_json(&mut ws);
    assert_eq!(event["event"]["type"], json!("thread-upserted"), "{event}");
    assert_eq!(
        event["event"]["thread"]["title"],
        json!("CRUD Thread"),
        "{event}"
    );
    let (status, body) = http_json(
        &addr,
        "GET",
        "/api/threads?projectId=p-crud",
        Some(&access),
        None,
    );
    assert_eq!(status, 200, "{body}");
    assert!(
        body["threads"]
            .as_array()
            .expect("threads")
            .iter()
            .any(|row| row["id"] == "t-crud"),
        "{body}"
    );

    let (status, body) = http_json(
        &addr,
        "PATCH",
        "/api/v1/threads/t-crud",
        Some(&access),
        Some(json!({
            "title": "CRUD Thread Renamed",
            "done": false,
            "starred": true,
            "updatedAt": "2026-02-02T00:00:00.000Z"
        })),
    );
    assert_eq!(status, 200, "{body}");
    assert_eq!(
        body["thread"]["title"],
        json!("CRUD Thread Renamed"),
        "{body}"
    );
    assert_eq!(body["thread"]["starred"], json!(1), "{body}");
    let event = read_ws_json(&mut ws);
    assert_eq!(
        event["event"]["type"],
        json!("thread-metadata-updated"),
        "{event}"
    );
    assert_eq!(
        event["event"]["thread"]["title"],
        json!("CRUD Thread Renamed"),
        "{event}"
    );

    // A missing thread is a 404; a malformed update is a 400.
    let (status, body) = http_json(
        &addr,
        "PATCH",
        "/api/v1/threads/missing",
        Some(&access),
        Some(json!({"title": "x", "updatedAt": "2026-02-02T00:00:00.000Z"})),
    );
    assert_eq!(status, 404, "{body}");
    assert_eq!(body["error"]["code"], json!("thread_not_found"), "{body}");
    let (status, body) = http_json(
        &addr,
        "PATCH",
        "/api/v1/threads/t-crud",
        Some(&access),
        Some(json!({"update": {}})),
    );
    assert_eq!(status, 400, "{body}");
    assert_eq!(body["error"]["code"], json!("invalid_thread"), "{body}");
    let (status, body) = http_json(
        &addr,
        "POST",
        "/api/v1/threads",
        Some(&access),
        Some(json!({"thread": {"title": "missing id"}})),
    );
    assert_eq!(status, 400, "{body}");
    assert_eq!(body["error"]["code"], json!("invalid_thread"), "{body}");

    let (status, body) = http_json(
        &addr,
        "DELETE",
        "/api/v1/threads/t-crud",
        Some(&access),
        None,
    );
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["deleted"], json!(true), "{body}");
    let event = read_ws_json(&mut ws);
    assert_eq!(event["event"]["type"], json!("thread-deleted"), "{event}");
    assert_eq!(event["event"]["threadId"], json!("t-crud"), "{event}");
    // Idempotent: no row, no event.
    let (status, body) = http_json(
        &addr,
        "DELETE",
        "/api/v1/threads/t-crud",
        Some(&access),
        None,
    );
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["deleted"], json!(false), "{body}");

    // The next broadcast must be the project delete (no spurious thread event).
    let (status, body) = http_json(
        &addr,
        "DELETE",
        "/api/v1/projects/p-crud",
        Some(&access),
        None,
    );
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["deleted"], json!(true), "{body}");
    let event = read_ws_json(&mut ws);
    assert_eq!(event["event"]["type"], json!("project-deleted"), "{event}");
    assert_eq!(event["event"]["projectId"], json!("p-crud"), "{event}");
    let (status, body) = http_json(&addr, "GET", "/api/projects", Some(&access), None);
    assert_eq!(status, 200, "{body}");
    assert!(
        body["projects"]
            .as_array()
            .expect("projects")
            .iter()
            .all(|row| row["id"] != "p-crud"),
        "{body}"
    );

    // ── Loopback hook ingress ────────────────────────────────────────
    let hook_event = json!({
        "protocolVersion": 1,
        "agentKind": "claude",
        "pluginVersion": "1.0.0",
        "threadId": "t-hook",
        "ts": 1_700_000_000_000u64,
        "intent": "session.needs_approval"
    });
    let (status, body) = http_json(
        &addr,
        "POST",
        "/v1/agent-event",
        None,
        Some(hook_event.clone()),
    );
    assert_eq!(status, 401, "{body}");
    assert_eq!(body["error"], json!("unauthorized"), "{body}");
    let (status, body) = http_json(
        &addr,
        "POST",
        "/v1/agent-event",
        Some("wrong-secret"),
        Some(hook_event.clone()),
    );
    assert_eq!(status, 401, "{body}");
    assert_eq!(body["error"], json!("unauthorized"), "{body}");

    let (status, body) = http_json(
        &addr,
        "POST",
        "/v1/agent-event",
        Some("e2e-hook-secret"),
        Some(hook_event),
    );
    assert_eq!(status, 202, "{body}");
    assert_eq!(body["ok"], json!(true), "{body}");
    let event = read_ws_json(&mut ws);
    assert_eq!(event["event"]["type"], json!("agent-event"), "{event}");
    assert_eq!(
        event["event"]["event"]["threadId"],
        json!("t-hook"),
        "{event}"
    );
    assert_eq!(
        event["event"]["event"]["intent"],
        json!("session.needs_approval"),
        "{event}"
    );
    // The frame carries the coordinator's normalized transition.
    assert_eq!(event["event"]["status"], json!("needs_approval"), "{event}");
    assert_eq!(
        event["event"]["attention"],
        json!("needs_approval"),
        "{event}"
    );

    let hook_auth = "Bearer e2e-hook-secret";
    let (status, _head, body) = http_raw(
        &addr,
        "POST",
        "/v1/agent-event",
        &[("Authorization", hook_auth)],
        Some("{not json"),
    );
    assert_eq!(status, 400, "{body}");
    assert_eq!(
        serde_json::from_str::<Value>(&body).expect("invalid JSON body")["error"],
        json!("invalid_json"),
        "{body}"
    );

    let unroutable = json!({
        "protocolVersion": 1,
        "agentKind": "claude",
        "pluginVersion": "1.0.0",
        "ts": 1,
        "intent": "session.turn_started"
    });
    let (status, body) = http_json(
        &addr,
        "POST",
        "/v1/agent-event",
        Some("e2e-hook-secret"),
        Some(unroutable),
    );
    assert_eq!(status, 400, "{body}");
    assert_eq!(body["error"], json!("invalid_envelope"), "{body}");

    // A plugin newer than this host is accepted with a downgraded 200 and
    // still publishes the coordinator's transition.
    let mut future = json!({
        "protocolVersion": 2,
        "agentKind": "claude",
        "pluginVersion": "1.0.0",
        "threadId": "t-hook",
        "ts": 2,
        "intent": "session.turn_finished"
    });
    let (status, body) = http_json(
        &addr,
        "POST",
        "/v1/agent-event",
        Some("e2e-hook-secret"),
        Some(future.clone()),
    );
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["ok"], json!(true), "{body}");
    assert_eq!(body["downgraded"], json!(true), "{body}");
    assert_eq!(body["supportedProtocol"], json!(1), "{body}");
    let event = read_ws_json(&mut ws);
    assert_eq!(
        event["event"]["event"]["intent"],
        json!("session.turn_finished"),
        "{event}"
    );
    assert_eq!(event["event"]["status"], json!("idle"), "{event}");
    assert_eq!(event["event"]["attention"], json!("none"), "{event}");

    // A plugin older than the supported window is refused with the window.
    future["protocolVersion"] = json!(0);
    let (status, body) = http_json(
        &addr,
        "POST",
        "/v1/agent-event",
        Some("e2e-hook-secret"),
        Some(future),
    );
    assert_eq!(status, 426, "{body}");
    assert_eq!(body["error"], json!("upgrade_required"), "{body}");
    assert_eq!(body["supportedProtocol"], json!(1), "{body}");
    assert_eq!(body["minProtocol"], json!(1), "{body}");

    // The 64 KiB cap is enforced before JSON parsing.
    let oversized = json!("x".repeat(64 * 1024));
    let (status, body) = http_json(
        &addr,
        "POST",
        "/v1/agent-event",
        Some("e2e-hook-secret"),
        Some(oversized),
    );
    assert_eq!(status, 413, "{body}");
    assert_eq!(body["error"], json!("payload_too_large"), "{body}");

    ws.send_frame(8, b"");
    let _ = ws.read_frame();
    stop_on_stdin_eof(running);
}

#[test]
fn hook_ingress_auto_generates_a_secret_when_enabled() {
    let dir = tempfile::tempdir().expect("tempdir");
    let root = dir.path().join("host-root");
    let running = spawn_hostd(&root, &["--exit-on-stdin-eof", "--hook-ingress"]);
    let addr = format!("127.0.0.1:{}", running.port);
    let ingress = &running.ready["hookIngress"];
    assert_eq!(ingress["secretGenerated"], json!(true), "{ingress}");
    let secret = ingress["secret"]
        .as_str()
        .expect("auto-generated hook secret")
        .to_owned();
    assert_eq!(secret.len(), 64, "{secret}");
    assert_eq!(
        ingress["url"],
        json!(format!("http://127.0.0.1:{}/v1/agent-event", running.port)),
        "{ingress}"
    );
    let hook_event = json!({
        "protocolVersion": 1,
        "agentKind": "codex",
        "pluginVersion": "1.0.0",
        "sessionId": "s-auto",
        "ts": 1,
        "intent": "session.turn_finished"
    });
    let (status, body) = http_json(
        &addr,
        "POST",
        "/v1/agent-event",
        Some("not-the-secret"),
        Some(hook_event.clone()),
    );
    assert_eq!(status, 401, "{body}");
    let (status, body) = http_json(
        &addr,
        "POST",
        "/v1/agent-event",
        Some(&secret),
        Some(hook_event),
    );
    assert_eq!(status, 202, "{body}");
    assert_eq!(body["ok"], json!(true), "{body}");
    stop_on_stdin_eof(running);
}

#[test]
fn hook_ingress_env_secret_enables_the_route_without_echoing_it() {
    let dir = tempfile::tempdir().expect("tempdir");
    let root = dir.path().join("host-root");
    let running = spawn_hostd_with_env(
        &root,
        &["--exit-on-stdin-eof"],
        &[("PORACODE_HOSTD_HOOK_SECRET", "env-hook-secret")],
    );
    let addr = format!("127.0.0.1:{}", running.port);
    let ingress = &running.ready["hookIngress"];
    assert_eq!(
        ingress["url"],
        json!(format!("http://127.0.0.1:{}/v1/agent-event", running.port)),
        "{ingress}"
    );
    assert!(
        ingress.get("secret").is_none(),
        "the env secret is not echoed: {ingress}"
    );
    let hook_event = json!({
        "protocolVersion": 1,
        "agentKind": "claude",
        "pluginVersion": "1.0.0",
        "threadId": "t-env",
        "ts": 1,
        "intent": "session.turn_started"
    });
    let (status, body) = http_json(
        &addr,
        "POST",
        "/v1/agent-event",
        Some("env-hook-secret"),
        Some(hook_event.clone()),
    );
    assert_eq!(status, 202, "{body}");
    let (status, body) = http_json(
        &addr,
        "POST",
        "/v1/agent-event",
        Some("wrong-secret"),
        Some(hook_event),
    );
    assert_eq!(status, 401, "{body}");
    stop_on_stdin_eof(running);
}

#[test]
fn ws_after_seq_replays_missed_events_and_resyncs_when_cursor_is_unusable() {
    let dir = tempfile::tempdir().expect("tempdir");
    let root = dir.path().join("host-root");
    seed_host_database(&root);
    let running = spawn_hostd(&root, &["--exit-on-stdin-eof", "--mint-pairing-token"]);
    let addr = format!("127.0.0.1:{}", running.port);
    let access = mint_access(&addr, &running);

    // Two mutations with no WS client connected: seq 1 and seq 2.
    for patch in [json!({ "theme": "light" }), json!({ "fontSize": 14 })] {
        let (status, body) = http_json(&addr, "PUT", "/api/settings", Some(&access), Some(patch));
        assert_eq!(status, 200, "{body}");
    }
    let (status, descriptor) = http_json(
        &addr,
        "GET",
        "/.well-known/poracode/environment",
        None,
        None,
    );
    assert_eq!(status, 200, "{descriptor}");
    let epoch = descriptor["eventEpoch"]
        .as_str()
        .expect("event epoch")
        .to_owned();
    assert_eq!(descriptor["eventSeq"], json!(2), "{descriptor}");

    // First WS connection on this session with a positive lastSeenSeq and no
    // epoch must resync, not replay.
    let (mut ws, _ready) = ws_connect(&addr, &access, "&lastSeenSeq=1");
    let resync = read_ws_json(&mut ws);
    assert_eq!(resync["type"], json!("resync-required"), "{resync}");
    assert_eq!(resync["reason"], json!("missing_epoch"), "{resync}");
    ws.send_frame(8, b"");
    let _ = ws.read_frame();
    drop(ws);

    // Reconnect after seq 1 with the right epoch: ready, then replay seq 2.
    let (mut ws, ready) = ws_connect(&addr, &access, &format!("&afterSeq=1&epoch={epoch}"));
    assert_eq!(ready["seq"], json!(2), "{ready}");
    assert_eq!(ready["epoch"], json!(epoch), "{ready}");
    let replay = read_ws_json(&mut ws);
    assert_eq!(replay["type"], json!("event"), "{replay}");
    assert_eq!(replay["seq"], json!(2), "{replay}");
    assert_eq!(
        replay["event"]["type"],
        json!("settings-updated"),
        "{replay}"
    );
    assert_eq!(
        replay["event"]["settings"]["fontSize"],
        json!(14),
        "{replay}"
    );
    ws.send_frame(1, br#"{"type":"ping"}"#);
    let pong = read_ws_json(&mut ws);
    assert_eq!(pong["type"], json!("pong"), "{pong}");
    ws.send_frame(8, b"");
    let _ = ws.read_frame();
    drop(ws);

    // Stale epoch: resync-required instead of a replay.
    let (mut ws, ready) = ws_connect(&addr, &access, "&afterSeq=1&epoch=stale-epoch");
    assert_eq!(ready["seq"], json!(2), "{ready}");
    let resync = read_ws_json(&mut ws);
    assert_eq!(resync["type"], json!("resync-required"), "{resync}");
    assert_eq!(resync["reason"], json!("epoch_mismatch"), "{resync}");
    assert_eq!(resync["epoch"], json!(epoch), "{resync}");
    ws.send_frame(8, b"");
    let _ = ws.read_frame();
    drop(ws);

    // Cursor ahead of the log: also resync-required.
    let (mut ws, _ready) = ws_connect(&addr, &access, &format!("&afterSeq=999&epoch={epoch}"));
    let resync = read_ws_json(&mut ws);
    assert_eq!(resync["type"], json!("resync-required"), "{resync}");
    assert_eq!(resync["reason"], json!("seq_ahead"), "{resync}");
    ws.send_frame(8, b"");
    let _ = ws.read_frame();
    drop(ws);

    // The canonical lastSeenSeq/lastSeenEpoch spellings replay identically.
    let (mut ws, ready) = ws_connect(
        &addr,
        &access,
        &format!("&lastSeenSeq=1&lastSeenEpoch={epoch}"),
    );
    assert_eq!(ready["seq"], json!(2), "{ready}");
    let replay = read_ws_json(&mut ws);
    assert_eq!(replay["type"], json!("event"), "{replay}");
    assert_eq!(replay["seq"], json!(2), "{replay}");
    ws.send_frame(8, b"");
    let _ = ws.read_frame();
    drop(ws);

    // An observed same-process session reconnecting with lastSeenSeq replays
    // seamlessly, whereas explicit eventEpoch=v1 without lastSeenEpoch resyncs.
    let (mut ws, _ready) = ws_connect(&addr, &access, "&lastSeenSeq=1");
    let replay = read_ws_json(&mut ws);
    assert_eq!(replay["type"], json!("event"), "{replay}");
    assert_eq!(replay["seq"], json!(2), "{replay}");
    ws.send_frame(8, b"");
    let _ = ws.read_frame();
    drop(ws);

    let (mut ws, _ready) = ws_connect(&addr, &access, "&eventEpoch=v1&lastSeenSeq=1");
    let resync = read_ws_json(&mut ws);
    assert_eq!(resync["type"], json!("resync-required"), "{resync}");
    assert_eq!(resync["reason"], json!("missing_epoch"), "{resync}");
    ws.send_frame(8, b"");
    let _ = ws.read_frame();

    stop_on_stdin_eof(running);
}

/// A loopback mock supervisor for one hostd bridge connection: it verifies
/// the host hello, answers one correlated request, pushes one event, then
/// holds the connection until hostd closes it on shutdown.
struct MockSupervisor {
    address: std::net::SocketAddr,
    handle: Option<std::thread::JoinHandle<()>>,
    hellos: Arc<Mutex<Vec<Value>>>,
}

impl MockSupervisor {
    fn start(token: &str) -> Self {
        let listener = std::net::TcpListener::bind(("127.0.0.1", 0)).expect("bind mock supervisor");
        let address = listener.local_addr().expect("mock supervisor address");
        let hellos: Arc<Mutex<Vec<Value>>> = Arc::new(Mutex::new(Vec::new()));
        let captured = Arc::clone(&hellos);
        let token = token.to_owned();
        let handle = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().expect("accept hostd bridge");
            stream
                .set_read_timeout(Some(Duration::from_secs(15)))
                .expect("mock supervisor read timeout");
            let mut decoder = poracode_framing::FrameDecoder::new(FRAMED_IPC_LIMIT);

            let hello = read_framed_json(&mut stream, &mut decoder);
            captured.lock().expect("mock hellos").push(hello.clone());
            assert_eq!(hello["kind"], json!("hello"), "{hello}");
            assert_eq!(hello["role"], json!("host"), "{hello}");
            assert_eq!(hello["protocolVersion"], json!(1), "{hello}");
            assert_eq!(hello["token"], json!(token), "{hello}");
            write_framed_json(
                &mut stream,
                &json!({
                    "kind": "hello",
                    "protocolVersion": 1,
                    "role": "supervisor",
                }),
            );

            let request = read_framed_json(&mut stream, &mut decoder);
            assert_eq!(
                request["type"],
                json!("getResourceAdmissionStatus"),
                "{request}"
            );
            assert_eq!(request["payload"], json!({"threadId": "t1"}), "{request}");
            let reply_to = request["id"].clone();
            assert!(
                reply_to.as_str().is_some_and(|id| id.starts_with("hostd-")),
                "{request}"
            );
            write_framed_json(
                &mut stream,
                &json!({
                    "replyTo": reply_to,
                    "ok": true,
                    "data": {"admission": "open", "threadId": "t1"},
                }),
            );
            write_framed_json(
                &mut stream,
                &json!({
                    "type": "thread-runtime-event",
                    "threadId": "t1",
                    "seq": 7,
                }),
            );

            // Hold the connection until hostd closes the bridge at shutdown.
            let mut closed = [0u8; 1];
            let _ = stream.read(&mut closed);
        });
        Self {
            address,
            handle: Some(handle),
            hellos,
        }
    }

    fn join(&mut self) -> Vec<Value> {
        if let Some(handle) = self.handle.take() {
            handle.join().expect("mock supervisor thread");
        }
        self.hellos.lock().expect("mock hellos").clone()
    }
}

#[test]
fn supervisor_bridge_proxies_authenticated_rpc_and_broadcasts_push_events() {
    let dir = tempfile::tempdir().expect("tempdir");
    let root = dir.path().join("host-root");
    let token = "hostd-supervisor-test-token";
    let mut supervisor = MockSupervisor::start(token);
    let supervisor_addr = supervisor.address.to_string();
    let running = spawn_hostd_with_env(
        &root,
        &[
            "--exit-on-stdin-eof",
            "--mint-pairing-token",
            "--supervisor-framed-addr",
            &supervisor_addr,
        ],
        &[("PORACODE_HOSTD_SUPERVISOR_FRAMED_TOKEN", token)],
    );
    assert_eq!(
        running.ready["supervisorBridge"],
        json!(true),
        "{}",
        running.ready
    );
    let addr = format!("127.0.0.1:{}", running.port);

    // The RPC route carries the same bearer gate as the rest of /api/*.
    let (status, body) = http_json(
        &addr,
        "POST",
        "/api/v1/supervisor/rpc",
        None,
        Some(json!({"method": "getResourceAdmissionStatus"})),
    );
    assert_eq!(status, 401, "{body}");
    assert_eq!(
        body["error"]["code"],
        json!("invalid_access_token"),
        "{body}"
    );

    let access = mint_access(&addr, &running);
    let (mut ws, ready) = ws_connect(&addr, &access, "");
    assert_eq!(ready["seq"], json!(0), "{ready}");

    let (status, body) = http_json(
        &addr,
        "POST",
        "/api/v1/supervisor/rpc",
        Some(&access),
        Some(json!({
            "method": "getResourceAdmissionStatus",
            "payload": {"threadId": "t1"},
        })),
    );
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["ok"], json!(true), "{body}");
    assert_eq!(body["result"]["admission"], json!("open"), "{body}");
    assert_eq!(body["result"]["threadId"], json!("t1"), "{body}");

    // The supervisor push frame arrives on the live WebSocket subscriber.
    let event = read_ws_json(&mut ws);
    assert_eq!(event["type"], json!("event"), "{event}");
    assert_eq!(event["seq"], json!(1), "{event}");
    assert_eq!(
        event["event"]["type"],
        json!("thread-runtime-event"),
        "{event}"
    );
    assert_eq!(event["event"]["seq"], json!(7), "{event}");
    assert_eq!(event["event"]["threadId"], json!("t1"), "{event}");

    ws.send_frame(8, b"");
    let _ = ws.read_frame();
    drop(ws);
    stop_on_stdin_eof(running);

    let hellos = supervisor.join();
    assert_eq!(hellos.len(), 1, "{hellos:?}");
    assert_eq!(hellos[0]["token"], json!(token), "{}", hellos[0]);
}

// ── v3 relay host link ──────────────────────────────────────────────────────

const MOCK_RELAY_WS_GUID: &str = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const MOCK_RELAY_PUBLIC_URL: &str = "https://relay.example/s/srv-1/";
const MOCK_RELAY_FORWARD_ORIGIN: &str = "https://fwd.example";
const MOCK_RELAY_FORWARD_OWNER: &str = "0123456789abcdef01234567";

/// A one-connection RFC 6455 v3 relay: registers the host, tunnels one HTTP
/// `req`, and hands the host's `res` back to the test.
struct MockRelayHostLink {
    addr: SocketAddr,
    served: mpsc::Receiver<Value>,
    handle: Option<std::thread::JoinHandle<()>>,
}

impl MockRelayHostLink {
    fn spawn(server_id: String, secret: String, origin_secret: Option<String>, path: &str) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind mock relay");
        let addr = listener.local_addr().expect("mock relay addr");
        let (served_tx, served_rx) = mpsc::channel();
        let path = path.to_owned();
        let handle = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().expect("accept relay host");
            stream
                .set_read_timeout(Some(Duration::from_secs(10)))
                .expect("mock relay read timeout");
            stream
                .set_write_timeout(Some(Duration::from_secs(10)))
                .expect("mock relay write timeout");
            let key = mock_relay_handshake(&mut stream);
            mock_relay_accept(&mut stream, &key);

            let register = mock_relay_read_json(&mut stream).expect("register frame");
            assert_eq!(register["t"], json!("register"), "{register}");
            assert_eq!(register["protocolVersion"], json!(3), "{register}");
            assert_eq!(register["serverId"], json!(server_id), "{register}");
            assert_eq!(register["secret"], json!(secret), "{register}");
            if let Some(origin_secret) = &origin_secret {
                assert_eq!(register["originSecret"], json!(origin_secret), "{register}");
            }

            mock_relay_send_json(
                &mut stream,
                &json!({
                    "t": "registered",
                    "serverId": server_id,
                    "publicUrl": MOCK_RELAY_PUBLIC_URL,
                    "httpStreaming": true,
                    "forwardOrigin": {
                        "baseUrl": MOCK_RELAY_FORWARD_ORIGIN,
                        "ownerId": MOCK_RELAY_FORWARD_OWNER,
                    },
                }),
            );
            mock_relay_send_json(
                &mut stream,
                &json!({
                    "t": "req",
                    "id": "relay-req-1",
                    "method": "GET",
                    "path": path,
                    "headers": {"accept": "application/json"},
                    "clientId": "relay-client-1",
                }),
            );
            let response = mock_relay_read_json(&mut stream).expect("relay response frame");
            served_tx.send(response).expect("relay served signal");
            // hostd closes the control link on shutdown (or drops it).
            let _ = mock_relay_read_frame(&mut stream);
        });
        Self {
            addr,
            served: served_rx,
            handle: Some(handle),
        }
    }

    fn join(mut self) {
        self.handle
            .take()
            .expect("mock relay handle")
            .join()
            .expect("mock relay thread");
    }
}

#[test]
fn relay_host_link_registers_and_proxies_healthz() {
    let dir = tempfile::tempdir().expect("tempdir");
    let root = dir.path().join("host-root");
    let origin_secret = "A".repeat(43);
    let relay = MockRelayHostLink::spawn(
        "srv-1".to_owned(),
        "top-secret".to_owned(),
        Some(origin_secret.clone()),
        "/healthz",
    );
    let relay_addr = relay.addr.to_string();
    let running = spawn_hostd_with_env(
        &root,
        &[
            "--exit-on-stdin-eof",
            "--relay-addr",
            &relay_addr,
            "--relay-server-id",
            "srv-1",
            "--relay-origin-secret",
            &origin_secret,
        ],
        &[("PORACODE_HOSTD_RELAY_SECRET", "top-secret")],
    );

    let ready = &running.ready;
    assert_eq!(
        ready["relay"]["publicUrl"],
        json!(MOCK_RELAY_PUBLIC_URL),
        "{ready}"
    );
    assert_eq!(
        ready["relay"]["forwardOrigin"],
        json!({
            "baseUrl": MOCK_RELAY_FORWARD_ORIGIN,
            "ownerId": MOCK_RELAY_FORWARD_OWNER,
        }),
        "{ready}"
    );

    let response = relay
        .served
        .recv_timeout(Duration::from_secs(10))
        .expect("relay response");
    assert_eq!(response["t"], json!("res"), "{response}");
    assert_eq!(response["id"], json!("relay-req-1"), "{response}");
    assert_eq!(response["status"], json!(200), "{response}");
    assert_eq!(
        response["headers"]["content-type"],
        json!("application/json"),
        "{response}"
    );
    // `{"ok":true}` from hostd's own `GET /healthz`.
    assert_eq!(response["body"], json!("eyJvayI6dHJ1ZX0="), "{response}");

    stop_on_stdin_eof(running);
    relay.join();
}

#[test]
fn relay_host_link_rejects_loopback_only_metrics() {
    let dir = tempfile::tempdir().expect("tempdir");
    let root = dir.path().join("host-root");
    let relay = MockRelayHostLink::spawn(
        "srv-1".to_owned(),
        "top-secret".to_owned(),
        None,
        "/metrics",
    );
    let relay_addr = relay.addr.to_string();
    let running = spawn_hostd_with_env(
        &root,
        &[
            "--exit-on-stdin-eof",
            "--framed-ipc",
            "--mint-pairing-token",
            "--relay-addr",
            &relay_addr,
            "--relay-server-id",
            "srv-1",
        ],
        &[("PORACODE_HOSTD_RELAY_SECRET", "top-secret")],
    );

    let response = relay
        .served
        .recv_timeout(Duration::from_secs(10))
        .expect("relay response");
    assert_eq!(response["t"], json!("res"), "{response}");
    assert_eq!(response["status"], json!(403), "{response}");
    assert_eq!(
        response["headers"]["content-type"],
        json!("application/json"),
        "{response}"
    );
    let expected = json!({
        "error": {
            "code": "loopback_only",
            "message": "This endpoint is only available on loopback.",
        }
    })
    .to_string();
    assert_eq!(
        response["body"],
        json!(mock_relay_base64_encode(expected.as_bytes())),
        "{response}"
    );

    stop_on_stdin_eof(running);
    relay.join();
}

fn mock_relay_handshake(stream: &mut TcpStream) -> String {
    let mut head = Vec::new();
    let mut byte = [0u8; 1];
    loop {
        let count = stream.read(&mut byte).expect("mock relay handshake read");
        assert_eq!(count, 1, "mock relay handshake closed early");
        head.push(byte[0]);
        if head.ends_with(b"\r\n\r\n") {
            break;
        }
    }
    let text = String::from_utf8(head).expect("mock relay handshake UTF-8");
    let mut lines = text.split("\r\n");
    assert_eq!(
        lines.next(),
        Some("GET /host HTTP/1.1"),
        "relay host client must dial GET /host"
    );
    lines
        .filter_map(|line| {
            let (name, value) = line.split_once(':')?;
            name.eq_ignore_ascii_case("sec-websocket-key")
                .then(|| value.trim().to_owned())
        })
        .next()
        .expect("Sec-WebSocket-Key")
}

fn mock_relay_accept(stream: &mut TcpStream, key: &str) {
    let response = format!(
        "HTTP/1.1 101 Switching Protocols\r\n\
         Upgrade: websocket\r\n\
         Connection: Upgrade\r\n\
         Sec-WebSocket-Accept: {}\r\n\
         \r\n",
        mock_relay_accept_value(key)
    );
    stream
        .write_all(response.as_bytes())
        .expect("mock relay accept write");
    stream.flush().expect("mock relay accept flush");
}

fn mock_relay_accept_value(key: &str) -> String {
    let input = format!("{key}{MOCK_RELAY_WS_GUID}");
    mock_relay_base64_encode(&mock_relay_sha1(input.as_bytes()))
}

fn mock_relay_send_json(stream: &mut TcpStream, value: &Value) {
    mock_relay_send_frame(stream, 0x1, value.to_string().as_bytes());
}

fn mock_relay_read_json(stream: &mut TcpStream) -> Option<Value> {
    let (opcode, payload) = mock_relay_read_frame(stream)?;
    assert_eq!(opcode, 0x1, "expected a text control frame");
    Some(serde_json::from_slice(&payload).expect("control frame JSON"))
}

fn mock_relay_send_frame(stream: &mut TcpStream, opcode: u8, payload: &[u8]) {
    let mut frame = Vec::with_capacity(payload.len() + 10);
    frame.push(0x80 | opcode);
    if payload.len() < 126 {
        frame.push(payload.len() as u8);
    } else if payload.len() <= u16::MAX as usize {
        frame.push(126);
        frame.extend_from_slice(&(payload.len() as u16).to_be_bytes());
    } else {
        frame.push(127);
        frame.extend_from_slice(&(payload.len() as u64).to_be_bytes());
    }
    frame.extend_from_slice(payload);
    stream.write_all(&frame).expect("mock relay frame write");
    stream.flush().expect("mock relay frame flush");
}

fn mock_relay_read_frame(stream: &mut TcpStream) -> Option<(u8, Vec<u8>)> {
    let mut head = [0u8; 2];
    if !mock_relay_read_exact_or_eof(stream, &mut head) {
        return None;
    }
    assert_eq!(head[0] & 0x70, 0, "client must not set RSV bits");
    let opcode = head[0] & 0x0f;
    assert_ne!(head[1] & 0x80, 0, "client frames must be masked");
    let mut length = u64::from(head[1] & 0x7f);
    if length == 126 {
        let mut extended = [0u8; 2];
        assert!(mock_relay_read_exact_or_eof(stream, &mut extended));
        length = u64::from(u16::from_be_bytes(extended));
    } else if length == 127 {
        let mut extended = [0u8; 8];
        assert!(mock_relay_read_exact_or_eof(stream, &mut extended));
        length = u64::from_be_bytes(extended);
    }
    let mut mask = [0u8; 4];
    assert!(mock_relay_read_exact_or_eof(stream, &mut mask));
    let mut payload = vec![0u8; usize::try_from(length).expect("mock relay payload length")];
    if !payload.is_empty() {
        assert!(mock_relay_read_exact_or_eof(stream, &mut payload));
    }
    for (index, byte) in payload.iter_mut().enumerate() {
        *byte ^= mask[index % 4];
    }
    Some((opcode, payload))
}

fn mock_relay_read_exact_or_eof(stream: &mut TcpStream, out: &mut [u8]) -> bool {
    let mut filled = 0usize;
    while filled < out.len() {
        match stream.read(&mut out[filled..]).expect("mock relay read") {
            0 => {
                assert_eq!(filled, 0, "mock relay connection closed mid-frame");
                return false;
            }
            count => filled += count,
        }
    }
    true
}

const MOCK_RELAY_BASE64_ALPHABET: &[u8; 64] =
    b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

fn mock_relay_base64_encode(data: &[u8]) -> String {
    let mut out = String::with_capacity(data.len().div_ceil(3) * 4);
    for chunk in data.chunks(3) {
        let b0 = u32::from(chunk[0]);
        let b1 = u32::from(*chunk.get(1).unwrap_or(&0));
        let b2 = u32::from(*chunk.get(2).unwrap_or(&0));
        let combined = (b0 << 16) | (b1 << 8) | b2;
        for slot in 0..4 {
            let shift = 18 - slot * 6;
            let index = usize::try_from((combined >> shift) & 0x3f).unwrap_or(0);
            let padding = (slot == 2 && chunk.len() < 2) || (slot == 3 && chunk.len() < 3);
            out.push(if padding {
                '='
            } else {
                MOCK_RELAY_BASE64_ALPHABET[index] as char
            });
        }
    }
    out
}

/// Pure-Rust SHA-1 for the RFC 6455 accept value (same helper shape as the
/// relay client's private copy).
fn mock_relay_sha1(input: &[u8]) -> [u8; 20] {
    let mut h: [u32; 5] = [
        0x6745_2301,
        0xEFCD_AB89,
        0x98BA_DCFE,
        0x1032_5476,
        0xC3D2_E1F0,
    ];
    let bit_len = (input.len() as u64).wrapping_mul(8);
    let mut message = input.to_vec();
    message.push(0x80);
    while message.len() % 64 != 56 {
        message.push(0);
    }
    message.extend_from_slice(&bit_len.to_be_bytes());
    for chunk in message.as_chunks::<64>().0 {
        let mut words = [0u32; 80];
        for (index, word) in words.iter_mut().take(16).enumerate() {
            let offset = index * 4;
            *word = u32::from_be_bytes([
                chunk[offset],
                chunk[offset + 1],
                chunk[offset + 2],
                chunk[offset + 3],
            ]);
        }
        for index in 16..80 {
            words[index] =
                (words[index - 3] ^ words[index - 8] ^ words[index - 14] ^ words[index - 16])
                    .rotate_left(1);
        }
        let (mut a, mut b, mut c, mut d, mut e) = (h[0], h[1], h[2], h[3], h[4]);
        for (index, word) in words.iter().enumerate() {
            let (f, k) = if index < 20 {
                ((b & c) | ((!b) & d), 0x5A82_7999)
            } else if index < 40 {
                (b ^ c ^ d, 0x6ED9_EBA1)
            } else if index < 60 {
                ((b & c) | (b & d) | (c & d), 0x8F1B_BCDC)
            } else {
                (b ^ c ^ d, 0xCA62_C1D6)
            };
            let tmp = a
                .rotate_left(5)
                .wrapping_add(f)
                .wrapping_add(e)
                .wrapping_add(k)
                .wrapping_add(*word);
            e = d;
            d = c;
            c = b.rotate_left(30);
            b = a;
            a = tmp;
        }
        h[0] = h[0].wrapping_add(a);
        h[1] = h[1].wrapping_add(b);
        h[2] = h[2].wrapping_add(c);
        h[3] = h[3].wrapping_add(d);
        h[4] = h[4].wrapping_add(e);
    }
    let mut out = [0u8; 20];
    for (index, word) in h.iter().enumerate() {
        out[index * 4..index * 4 + 4].copy_from_slice(&word.to_be_bytes());
    }
    out
}

#[test]
fn attachment_upload_download_and_strict_rejections() {
    let dir = tempfile::tempdir().expect("tempdir");
    let root = dir.path().join("host-root");
    let running = spawn_hostd(&root, &["--exit-on-stdin-eof", "--mint-pairing-token"]);
    let addr = format!("127.0.0.1:{}", running.port);
    let access = mint_access(&addr, &running);

    let payload = b"content-addressed attachment\n";
    let encoded = mock_relay_base64_encode(payload);
    let (status, record) = http_json(
        &addr,
        "POST",
        "/api/v1/attachments",
        Some(&access),
        Some(json!({
            "mimeType": "text/plain",
            "dataBase64": encoded,
            "filename": "note.txt",
        })),
    );
    assert_eq!(status, 201, "{record}");
    let id = record["id"].as_str().expect("attachment id").to_owned();
    assert_eq!(id.len(), 64, "{record}");
    assert!(
        id.bytes()
            .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f')),
        "{record}"
    );
    assert_eq!(record["mimeType"], json!("text/plain"), "{record}");
    assert_eq!(record["sizeBytes"], json!(payload.len()), "{record}");
    assert_eq!(record["filename"], json!("note.txt"), "{record}");
    assert_eq!(
        std::fs::read(root.join("attachments").join(&id)).expect("stored body"),
        payload
    );

    // The upload route alone gets the base64-expanded body budget: a payload
    // well over the 1 MiB JSON cap still stores.
    let large_payload = vec![b'a'; 2 * 1024 * 1024];
    let (status, large_record) = http_json(
        &addr,
        "POST",
        "/api/v1/attachments",
        Some(&access),
        Some(json!({
            "mimeType": "text/plain",
            "dataBase64": mock_relay_base64_encode(&large_payload),
        })),
    );
    assert_eq!(status, 201, "{large_record}");
    assert_eq!(
        large_record["sizeBytes"],
        json!(large_payload.len()),
        "{large_record}"
    );
    let sidecar: Value = serde_json::from_str(
        &std::fs::read_to_string(root.join("attachments").join(format!("{id}.json")))
            .expect("stored sidecar"),
    )
    .expect("sidecar JSON");
    assert_eq!(sidecar["id"], json!(id));
    assert_eq!(sidecar["mimeType"], json!("text/plain"));
    assert_eq!(sidecar["sizeBytes"], json!(payload.len()));

    let authorization = format!("Bearer {access}");
    let (status, head, body_text) = http_raw(
        &addr,
        "GET",
        &format!("/api/v1/attachments/{id}"),
        &[("Authorization", authorization.as_str())],
        None,
    );
    assert_eq!(status, 200, "{head}\n{body_text}");
    assert_eq!(body_text.as_bytes(), payload);
    assert!(head.contains("Content-Type: text/plain"), "{head}");
    assert!(head.contains("X-Content-Type-Options: nosniff"), "{head}");
    assert!(
        head.contains("Cache-Control: private, max-age=31536000, immutable"),
        "{head}"
    );

    // A MIME type outside the allowlist is a 400, not a stored file.
    let (status, body) = http_json(
        &addr,
        "POST",
        "/api/v1/attachments",
        Some(&access),
        Some(json!({"mimeType": "text/html", "dataBase64": encoded})),
    );
    assert_eq!(status, 400, "{body}");
    assert_eq!(body["error"]["code"], json!("invalid_attachment"), "{body}");

    // Percent-encoded traversal stays a single malformed id and never
    // reaches the filesystem: 400 from the id validator.
    let (status, body) = http_json(
        &addr,
        "GET",
        "/api/v1/attachments/%2e%2e%2f%2e%2e%2fetc%2fpasswd",
        Some(&access),
        None,
    );
    assert_eq!(status, 400, "{body}");
    assert_eq!(body["error"]["code"], json!("invalid_attachment"), "{body}");

    // A syntactically valid but absent id is a 404.
    let (status, body) = http_json(
        &addr,
        "GET",
        &format!("/api/v1/attachments/{}", "a".repeat(64)),
        Some(&access),
        None,
    );
    assert_eq!(status, 404, "{body}");
    assert_eq!(
        body["error"]["code"],
        json!("attachment_not_found"),
        "{body}"
    );

    // Uploads require session:operate; no bearer is refused.
    let (status, body) = http_json(
        &addr,
        "POST",
        "/api/v1/attachments",
        None,
        Some(json!({"mimeType": "text/plain", "dataBase64": ""})),
    );
    assert_eq!(status, 401, "{body}");

    stop_on_stdin_eof(running);
}

#[cfg(unix)]
#[test]
fn symlinked_host_skills_tree_does_not_authorize_its_external_target() {
    let dir = tempfile::tempdir().expect("tempdir");
    let root = dir.path().join("host-root");
    std::fs::create_dir_all(&root).expect("create host root");
    let external = dir.path().join("external-skills");
    std::fs::create_dir_all(external.join("outside")).expect("create external skills");
    std::fs::write(
        external.join("outside/SKILL.md"),
        "---\nname: outside\ndescription: Outside skills.\n---\n",
    )
    .expect("write outside skill");
    std::os::unix::fs::symlink(&external, root.join("skills")).expect("symlink host skills");

    let running = spawn_hostd(&root, &["--exit-on-stdin-eof", "--mint-pairing-token"]);
    let addr = format!("127.0.0.1:{}", running.port);
    let access = mint_access(&addr, &running);
    // The symlinked host skills tree must not make its target an allowed root.
    let (status, body) = http_json(
        &addr,
        "GET",
        &format!("/api/v1/supervisor/skills?root={}", external.display()),
        Some(&access),
        None,
    );
    assert_eq!(status, 403, "{body}");
    assert_eq!(
        body["error"]["code"],
        json!("forbidden_skill_root"),
        "{body}"
    );
    stop_on_stdin_eof(running);
}

#[cfg(unix)]
#[test]
fn default_host_skills_symlink_is_refused() {
    let dir = tempfile::tempdir().expect("tempdir");
    let root = dir.path().join("host-root");
    std::fs::create_dir_all(&root).expect("create host root");
    let external = dir.path().join("external-skills");
    std::fs::create_dir_all(external.join("outside")).expect("create external skills");
    std::fs::write(
        external.join("outside/SKILL.md"),
        "---\nname: outside\ndescription: Outside skills.\n---\n",
    )
    .expect("write outside skill");
    std::os::unix::fs::symlink(&external, root.join("skills")).expect("symlink host skills");

    let running = spawn_hostd(&root, &["--exit-on-stdin-eof", "--mint-pairing-token"]);
    let addr = format!("127.0.0.1:{}", running.port);
    let access = mint_access(&addr, &running);
    let (status, body) = http_json(
        &addr,
        "GET",
        "/api/v1/supervisor/skills",
        Some(&access),
        None,
    );
    assert_eq!(status, 403, "{body}");
    assert_eq!(
        body["error"]["code"],
        json!("forbidden_skill_root"),
        "{body}"
    );
    stop_on_stdin_eof(running);
}

#[test]
fn managed_stdio_requires_a_live_lease_and_preserves_profile_on_upgrade() {
    use poracode_hostdb_writer::migrations::{
        LATEST_SCHEMA_VERSION, open_and_migrate, read_stored_schema_version, registry_digest,
    };
    let dir = tempfile::tempdir().expect("profile directory");
    let namespace = dir.path().join("QA profile");
    let root = dir.path().join("QA profile.host-v1");
    std::fs::create_dir(&root).expect("host root");
    let db_path = root.join("state.sqlite");
    let generation = uuid::Uuid::new_v4().to_string();
    std::fs::write(
        dir.path().join("QA profile.host-owner.json"),
        json!({
            "formatVersion": 1, "managedHostProtocol": 1, "generation": generation,
            "profileNamespace": namespace, "dataRoot": root, "phase": "ready"
        })
        .to_string(),
    )
    .expect("namespace record");
    let lease = rusqlite::Connection::open(dir.path().join("QA profile.host-owner.sqlite"))
        .expect("namespace lease");
    let command = |owner: &str| {
        let mut command = Command::new(env!("CARGO_BIN_EXE_poracode-hostd"));
        command
            .arg("--managed-stdio-v2")
            .arg(&root)
            .arg(owner)
            .arg(LATEST_SCHEMA_VERSION.to_string())
            .arg(registry_digest());
        command
    };
    let refuse = |owner: &str| {
        let output = command(owner).output().expect("launch daemon");
        assert!(!output.status.success());
        assert!(output.stdout.is_empty());
    };
    refuse(&generation);
    lease
        .execute_batch("BEGIN EXCLUSIVE")
        .expect("lock namespace");
    refuse("stale");
    assert!(!db_path.exists());

    {
        let db = open_and_migrate(&db_path).expect("create fixture");
        db.execute_batch(
            "DROP TABLE thread_terminal_stream_ledger;
             UPDATE app_state SET value='83' WHERE key='schema_version';
             INSERT INTO app_state(key,value) VALUES ('qa.marker','retained');",
        )
        .expect("stage pre-ledger schema");
    }
    for _ in 0..2 {
        let mut child = command(&generation)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .expect("start managed daemon");
        let lines = line_reader(child.stdout.take().expect("stdout"));
        let mut input = child.stdin.take().expect("stdin");
        writeln!(input, "{}", json!({"op":"ping","id":1})).expect("ping");
        let reply = lines
            .recv_timeout(Duration::from_secs(20))
            .expect("ready receipt");
        assert_eq!(
            serde_json::from_str::<Value>(&reply).expect("parse pong"),
            json!({"id":1,"ok":true,"result":{"pong":true}})
        );
        refuse(&generation);
        let contender = rusqlite::Connection::open(dir.path().join("QA profile.host-data.sqlite"))
            .expect("data fence");
        contender.busy_timeout(Duration::ZERO).expect("do not wait");
        let busy = contender
            .execute_batch("BEGIN EXCLUSIVE")
            .expect_err("managed headless fence");
        assert_eq!(
            busy.sqlite_error_code(),
            Some(rusqlite::ErrorCode::DatabaseBusy)
        );
        #[cfg(unix)]
        for signal in [libc::SIGTERM, libc::SIGINT] {
            // SAFETY: this is our unreaped child. Its PID cannot be reused.
            assert_eq!(unsafe { libc::kill(child.id() as libc::pid_t, signal) }, 0);
            let request = json!({
                "id": 2, "op": "set_state",
                "params": {"key": "qa.tail", "value": "flushed"}
            });
            writeln!(input, "{request}").expect("last write");
            let receipt = lines
                .recv_timeout(Duration::from_secs(5))
                .expect("write receipt");
            assert_eq!(
                serde_json::from_str::<Value>(&receipt).expect("parse write receipt"),
                json!({"id":2,"ok":true,"result":null})
            );
        }
        drop(input);
        assert!(child.wait().expect("join on EOF").success());
        assert!(!root.join(".host-owner.json").exists());
        contender
            .execute_batch("BEGIN EXCLUSIVE; ROLLBACK")
            .expect("released on EOF");
    }
    let db = rusqlite::Connection::open(&db_path).expect("reopen fixture");
    assert_eq!(read_stored_schema_version(&db), LATEST_SCHEMA_VERSION);
    assert!(
        db.table_exists(None, "thread_terminal_stream_ledger")
            .expect("ledger")
    );
    let marker: String = db
        .query_row(
            "SELECT value FROM app_state WHERE key='qa.marker'",
            [],
            |row| row.get(0),
        )
        .expect("marker");
    assert_eq!(marker, "retained");
    #[cfg(unix)]
    assert_eq!(
        db.query_row(
            "SELECT value FROM app_state WHERE key='qa.tail'",
            [],
            |row| row.get::<_, String>(0)
        )
        .expect("final managed write"),
        "flushed"
    );
    let integrity: String = db
        .query_row("PRAGMA quick_check", [], |row| row.get(0))
        .expect("integrity");
    assert_eq!(integrity, "ok");
}
