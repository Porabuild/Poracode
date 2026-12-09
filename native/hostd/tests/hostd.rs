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
    writeln!(
        stream,
        "GET {path} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n"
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
            "helperVersion": "0.1.0",
            "protocolVersion": 1,
            "platform": platform_name(),
            "arch": arch_name(),
            "capabilities": [
                "owner-lease-v1",
                "data-fence-v1",
                "http-ops-v1",
                "helper-supervisor-v1"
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
    assert_eq!(body, json!({ "error": "not_found" }));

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
            assert_eq!(body, json!({ "error": "metrics_loopback_only" }));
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
