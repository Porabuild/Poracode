//! Integration coverage for the in-distro HTTP bridge. These tests launch the
//! packaged executable and use only loopback sockets and synthetic secrets.

#![cfg(target_os = "linux")]

use std::{
    io::{BufRead, BufReader, Read, Write},
    net::{Shutdown, SocketAddr, TcpListener, TcpStream},
    process::{Child, ChildStdin, Command, Stdio},
    sync::mpsc::{self, Receiver},
    thread,
    time::{Duration, Instant},
};

use serde_json::{Value, json};

const SECRET: &str = "synthetic-bridge-test-secret";
const MCP_TOKEN: &str = "synthetic-loopback-mcp-token";
const TIMEOUT: Duration = Duration::from_secs(5);
const MAX_HOOK_BODY_BYTES: usize = 64 * 1024;

type TestResult<T = ()> = Result<T, Box<dyn std::error::Error + Send + Sync>>;

struct Bridge {
    child: Child,
    stdin: Option<ChildStdin>,
    lines: Receiver<Value>,
    addr: SocketAddr,
}

impl Bridge {
    fn start(extra_env: &[(&str, &str)]) -> TestResult<Self> {
        let binary = std::env::var_os("PORACODE_WSLEXEC_TEST_BIN")
            .unwrap_or_else(|| env!("CARGO_BIN_EXE_poracode-wslexec").into());
        let mut command = Command::new(binary);
        command
            .arg("--bridge-v1")
            .env("PORACODE_HOOK_SECRET", SECRET)
            .env("PORACODE_HOOK_PROTOCOL_VERSION", "1")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        for (key, value) in extra_env {
            command.env(key, value);
        }
        let mut child = command.spawn()?;
        let stdin = child.stdin.take().ok_or("bridge stdin missing")?;
        let stdout = child.stdout.take().ok_or("bridge stdout missing")?;
        let (tx, lines) = mpsc::channel();
        thread::spawn(move || {
            let reader = BufReader::new(stdout);
            for line in reader.lines() {
                let Ok(line) = line else { break };
                let Ok(value) = serde_json::from_str::<Value>(&line) else {
                    continue;
                };
                if tx.send(value).is_err() {
                    break;
                }
            }
        });
        let mut bridge = Self {
            child,
            stdin: Some(stdin),
            lines,
            addr: SocketAddr::from(([127, 0, 0, 1], 0)),
        };
        let boot = bridge.next_line(TIMEOUT)?;
        assert_eq!(boot["type"], "boot", "unexpected bridge boot: {boot}");
        assert_eq!(boot["protocolVersion"], 1, "unexpected bridge boot: {boot}");
        assert_eq!(boot["version"], "3.0.0", "unexpected bridge boot: {boot}");
        let port = boot["port"].as_u64().ok_or("boot port missing")?;
        let port = u16::try_from(port)?;
        bridge.addr = SocketAddr::from(([127, 0, 0, 1], port));
        Ok(bridge)
    }

    fn next_line(&self, timeout: Duration) -> TestResult<Value> {
        self.lines
            .recv_timeout(timeout)
            .map_err(|error| format!("waiting for bridge output: {error}").into())
    }

    fn close_stdin(&mut self) {
        drop(self.stdin.take());
    }

    fn wait_for_exit(&mut self, timeout: Duration) -> TestResult<std::process::ExitStatus> {
        let deadline = Instant::now() + timeout;
        loop {
            if let Some(status) = self.child.try_wait()? {
                return Ok(status);
            }
            if Instant::now() >= deadline {
                return Err("bridge did not exit after parent-pipe EOF".into());
            }
            thread::sleep(Duration::from_millis(10));
        }
    }
}

impl Drop for Bridge {
    fn drop(&mut self) {
        self.close_stdin();
        if self.child.try_wait().ok().flatten().is_none() {
            let _ = self.child.kill();
            let _ = self.child.wait();
        }
    }
}

struct Response {
    status: u16,
    headers: Vec<(String, String)>,
    body: Vec<u8>,
}

impl Response {
    fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(key, _)| key.eq_ignore_ascii_case(name))
            .map(|(_, value)| value.as_str())
    }

    fn json(&self) -> TestResult<Value> {
        Ok(serde_json::from_slice(&self.body)?)
    }
}

fn request(
    addr: SocketAddr,
    method: &str,
    path: &str,
    headers: &[(&str, &str)],
    body: &[u8],
) -> TestResult<Response> {
    let mut stream = TcpStream::connect_timeout(&addr, TIMEOUT)?;
    stream.set_read_timeout(Some(TIMEOUT))?;
    stream.set_write_timeout(Some(TIMEOUT))?;
    write!(
        stream,
        "{method} {path} HTTP/1.1\r\nHost: {addr}\r\nConnection: close\r\nContent-Length: {}\r\n",
        body.len()
    )?;
    for (name, value) in headers {
        write!(stream, "{name}: {value}\r\n")?;
    }
    stream.write_all(b"\r\n")?;
    stream.write_all(body)?;
    stream.shutdown(Shutdown::Write)?;

    let mut raw = Vec::new();
    stream.read_to_end(&mut raw)?;
    let boundary = raw
        .windows(4)
        .position(|window| window == b"\r\n\r\n")
        .ok_or("invalid HTTP response: no header boundary")?;
    let head = std::str::from_utf8(&raw[..boundary])?;
    let mut lines = head.split("\r\n");
    let status_line = lines.next().ok_or("missing HTTP status line")?;
    let status = status_line
        .split_ascii_whitespace()
        .nth(1)
        .ok_or("missing HTTP status")?
        .parse::<u16>()?;
    let headers = lines
        .filter_map(|line| {
            let (name, value) = line.split_once(':')?;
            Some((name.trim().to_owned(), value.trim().to_owned()))
        })
        .collect();
    Ok(Response {
        status,
        headers,
        body: raw[boundary + 4..].to_vec(),
    })
}

fn hook_request(addr: SocketAddr, body: &[u8], bearer: Option<&str>) -> TestResult<Response> {
    let mut headers = vec![("content-type", "application/json")];
    if let Some(bearer) = bearer {
        headers.push(("authorization", bearer));
    }
    request(addr, "POST", "/v1/agent-event", &headers, body)
}

#[test]
fn bridge_boot_hook_auth_validation_removed_routes_and_eof_shutdown() -> TestResult {
    let mut bridge = Bridge::start(&[])?;

    let unauthenticated = hook_request(bridge.addr, b"{}", None)?;
    assert_eq!(unauthenticated.status, 401);

    let event = json!({
        "protocolVersion": 1,
        "agentKind": "fixture-agent",
        "pluginVersion": "fixture-version",
        "ts": 1,
        "intent": "session.started",
        "sessionId": "synthetic-session",
    });
    let body = serde_json::to_vec(&event)?;
    let accepted = hook_request(
        bridge.addr,
        &body,
        Some("Bearer synthetic-bridge-test-secret"),
    )?;
    assert_eq!(accepted.status, 202);
    assert_eq!(accepted.json()?["ok"], true);
    let event_output = bridge.next_line(TIMEOUT)?;
    assert_eq!(event_output["type"], "event");
    assert_eq!(event_output["payload"], event);

    let malformed = hook_request(
        bridge.addr,
        b"{broken-json",
        Some("Bearer synthetic-bridge-test-secret"),
    )?;
    assert_eq!(malformed.status, 400);

    let oversized = hook_request(
        bridge.addr,
        &vec![b'x'; MAX_HOOK_BODY_BYTES + 1],
        Some("Bearer synthetic-bridge-test-secret"),
    )?;
    assert_eq!(oversized.status, 413);

    let old_protocol = hook_request(
        bridge.addr,
        br#"{"protocolVersion":0}"#,
        Some("Bearer synthetic-bridge-test-secret"),
    )?;
    assert_eq!(old_protocol.status, 426);
    assert_eq!(old_protocol.json()?["supportedProtocol"], 1);

    for route in ["/v1/git/exec", "/v1/watch/subscribe", "/v1/process/list"] {
        let denied = request(
            bridge.addr,
            "POST",
            route,
            &[("authorization", "Bearer synthetic-bridge-test-secret")],
            b"{}",
        )?;
        assert_eq!(denied.status, 404, "legacy route {route} was exposed");
    }

    bridge.close_stdin();
    let status = bridge.wait_for_exit(TIMEOUT)?;
    assert!(status.success(), "bridge exit status: {status}");
    assert!(TcpStream::connect_timeout(&bridge.addr, Duration::from_millis(100)).is_err());
    Ok(())
}

#[test]
fn browser_mcp_proxy_is_bearer_guarded_and_stays_on_loopback() -> TestResult {
    // WSL NAT resolves the configured endpoint to the Windows host gateway.
    // The local upstream fixture is covered by the dispatch unit test there.
    let nat = Command::new("wslinfo")
        .env_clear()
        .env("PATH", "/usr/bin:/bin:/usr/sbin:/sbin")
        .arg("--networking-mode")
        .output()
        .is_ok_and(|output| {
            output.status.success() && String::from_utf8_lossy(&output.stdout).trim() == "nat"
        });
    if nat {
        let mut bridge = Bridge::start(&[
            ("PORACODE_BROWSER_MCP_URL", "http://127.0.0.1:9"),
            ("PORACODE_BROWSER_MCP_TOKEN", MCP_TOKEN),
        ])?;
        assert_eq!(
            request(bridge.addr, "POST", "/mcp", &[], b"{}")?.status,
            401
        );
        bridge.close_stdin();
        assert!(bridge.wait_for_exit(TIMEOUT)?.success());
        return Ok(());
    }

    let upstream = TcpListener::bind(("127.0.0.1", 0))?;
    upstream.set_nonblocking(false)?;
    let upstream_addr = upstream.local_addr()?;
    let upstream_task = thread::spawn(move || -> TestResult {
        let (mut socket, _) = upstream.accept()?;
        socket.set_read_timeout(Some(TIMEOUT))?;
        socket.set_write_timeout(Some(TIMEOUT))?;
        let mut request_bytes = Vec::new();
        let mut chunk = [0_u8; 4096];
        loop {
            let count = socket.read(&mut chunk)?;
            if count == 0 {
                break;
            }
            request_bytes.extend_from_slice(&chunk[..count]);
            if let Some(boundary) = request_bytes
                .windows(4)
                .position(|part| part == b"\r\n\r\n")
            {
                let head = std::str::from_utf8(&request_bytes[..boundary])?;
                let content_length = head
                    .lines()
                    .find_map(|line| {
                        let (name, value) = line.split_once(':')?;
                        name.eq_ignore_ascii_case("content-length")
                            .then(|| value.trim().parse::<usize>().ok())
                            .flatten()
                    })
                    .unwrap_or(0);
                if request_bytes.len() >= boundary + 4 + content_length {
                    break;
                }
            }
        }
        let request_text = String::from_utf8_lossy(&request_bytes);
        assert!(
            request_text.starts_with("POST /mcp "),
            "unexpected upstream request: {request_text}"
        );
        assert!(
            request_text
                .to_ascii_lowercase()
                .contains("authorization: bearer synthetic-loopback-mcp-token")
        );
        assert!(request_text.contains("\"method\":\"initialize\""));

        let response_body = br#"{"jsonrpc":"2.0","id":41,"result":{"ok":true}}"#;
        write!(
            socket,
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nMcp-Session-Id: fixture-session\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
            response_body.len()
        )?;
        socket.write_all(response_body)?;
        Ok(())
    });

    let upstream_url = format!("http://{upstream_addr}");
    let mut bridge = Bridge::start(&[
        ("PORACODE_BROWSER_MCP_URL", &upstream_url),
        ("PORACODE_BROWSER_MCP_TOKEN", MCP_TOKEN),
    ])?;

    let unauthorized = request(bridge.addr, "POST", "/mcp", &[], b"{}")?;
    assert_eq!(unauthorized.status, 401);

    let mcp_body = br#"{"jsonrpc":"2.0","id":41,"method":"initialize","params":{}}"#;
    let response = request(
        bridge.addr,
        "POST",
        "/mcp",
        &[
            ("authorization", "Bearer synthetic-bridge-test-secret"),
            ("content-type", "application/json"),
            ("mcp-session-id", "agent-session"),
        ],
        mcp_body,
    )?;
    assert_eq!(response.status, 200);
    assert_eq!(response.header("mcp-session-id"), Some("fixture-session"));
    assert_eq!(serde_json::from_slice::<Value>(&response.body)?["id"], 41);
    upstream_task
        .join()
        .map_err(|_| "upstream fixture panicked")??;

    bridge.close_stdin();
    assert!(bridge.wait_for_exit(TIMEOUT)?.success());
    Ok(())
}
