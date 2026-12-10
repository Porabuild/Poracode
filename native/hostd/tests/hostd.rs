#![allow(clippy::expect_used)]
use serde_json::{Value, json};
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpStream, UdpSocket};
use std::path::Path;
use std::process::{Child, ChildStdin, Command, Output, Stdio};
use std::sync::mpsc;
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

fn spawn_hostd(root: &Path, extra: &[&str]) -> RunningHostd {
    let mut child = Command::new(env!("CARGO_BIN_EXE_poracode-hostd"))
        .arg("--serve")
        .arg("--root")
        .arg(root)
        .args(extra)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn hostd");
    let stdin = child.stdin.take();
    let stdout = child.stdout.take().expect("hostd stdout");
    let ready_line = line_reader(stdout)
        .recv_timeout(Duration::from_secs(15))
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
                "static-web-v1"
            ],
        })
    );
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
        let _ = writeln!(
            stream,
            "GET /metrics HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n"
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
    assert_eq!(body["schemaVersion"], 84, "{body}");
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
    assert_eq!(ready, json!({ "type": "ready", "seq": 0 }));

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

    stop_on_stdin_eof(running);
}
