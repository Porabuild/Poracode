//! Loopback operational HTTP for `poracode-hostd`, served directly on
//! `std::net::TcpListener` (no HTTP framework dependency for the
//! foundation surface).
//!
//! - `GET /healthz` is public and fixed: `200 {"ok":true}`, no disclosure.
//! - `GET /metrics` is loopback-only and reports uptime, the owner
//!   generation, the request count, and the verified helper records.
//! - Every other route is `404 {"error":"not_found"}`.

use std::io::{Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::{Duration, Instant};

use serde_json::{Value, json};

/// State advertised by `/metrics`. The request counter only ever advances;
/// `helpers` is the verified-record JSON captured at startup.
pub struct ServerState {
    owner_generation: String,
    started: Instant,
    requests_total: AtomicU64,
    helpers: Value,
}

impl ServerState {
    /// Start accounting from `helpers` (already-rendered JSON) and capture
    /// the uptime origin now.
    pub fn new(owner_generation: String, helpers: Value) -> Self {
        ServerState {
            owner_generation,
            started: Instant::now(),
            requests_total: AtomicU64::new(0),
            helpers,
        }
    }

    /// Requests handled since startup, including the in-flight one.
    pub fn requests_total(&self) -> u64 {
        self.requests_total.load(Ordering::SeqCst)
    }

    /// Milliseconds since the state was created.
    pub fn uptime_ms(&self) -> u64 {
        u64::try_from(self.started.elapsed().as_millis()).unwrap_or(u64::MAX)
    }
}

/// A bound, non-blocking HTTP listener. [`HttpServer::serve`] polls the
/// shutdown flag between accepts so shutdown stops new connections
/// promptly without a self-connect wakeup.
pub struct HttpServer {
    listener: TcpListener,
    state: ServerState,
}

impl HttpServer {
    /// Bind `host:port` (port 0 picks a free port; read it back with
    /// [`HttpServer::local_addr`]).
    pub fn bind(host: &str, port: u16, state: ServerState) -> std::io::Result<Self> {
        let listener = TcpListener::bind((host, port))?;
        listener.set_nonblocking(true)?;
        Ok(HttpServer { listener, state })
    }

    /// The bound address, with the effective port when 0 was requested.
    pub fn local_addr(&self) -> std::io::Result<SocketAddr> {
        self.listener.local_addr()
    }

    /// Accept and answer connections until `shutdown` is set. Connections
    /// are handled one at a time; the ops surface is loopback polls, not a
    /// hot path.
    pub fn serve(&self, shutdown: &AtomicBool) {
        loop {
            if shutdown.load(Ordering::SeqCst) {
                return;
            }
            match self.listener.accept() {
                Ok((stream, peer)) => handle_connection(stream, peer, &self.state),
                Err(_) => std::thread::sleep(Duration::from_millis(10)),
            }
        }
    }
}

fn handle_connection(mut stream: TcpStream, peer: SocketAddr, state: &ServerState) {
    state.requests_total.fetch_add(1, Ordering::SeqCst);
    let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
    let request_line = read_request_line(&mut stream);
    let (status, reason, body) = route(&request_line, peer, state);
    let response = format!(
        "HTTP/1.1 {status} {reason}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    let _ = stream.write_all(response.as_bytes());
    let _ = stream.flush();
}

fn read_request_line(stream: &mut TcpStream) -> String {
    let mut buffer = [0u8; 4096];
    let mut data: Vec<u8> = Vec::new();
    loop {
        match stream.read(&mut buffer) {
            Ok(0) => break,
            Ok(count) => {
                data.extend_from_slice(&buffer[..count]);
                if data.len() >= 8192 || data.windows(4).any(|w| w == b"\r\n\r\n") {
                    break;
                }
            }
            Err(_) => break,
        }
    }
    let text = String::from_utf8_lossy(&data);
    text.lines().next().unwrap_or("").to_owned()
}

fn route(request_line: &str, peer: SocketAddr, state: &ServerState) -> (u16, &'static str, String) {
    let mut parts = request_line.split_whitespace();
    let method = parts.next().unwrap_or("");
    let raw_path = parts.next().unwrap_or("");
    let path = raw_path.split('?').next().unwrap_or("");
    if method == "GET" && path == "/healthz" {
        return (200, "OK", json!({ "ok": true }).to_string());
    }
    if method == "GET" && path == "/metrics" {
        if !peer.ip().is_loopback() {
            return (
                403,
                "Forbidden",
                json!({ "error": "metrics_loopback_only" }).to_string(),
            );
        }
        let body = json!({
            "ok": true,
            "uptimeMs": state.uptime_ms(),
            "ownerGeneration": state.owner_generation,
            "requestsTotal": state.requests_total(),
            "helpers": state.helpers.clone(),
        });
        return (200, "OK", body.to_string());
    }
    (
        404,
        "Not Found",
        json!({ "error": "not_found" }).to_string(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn state() -> ServerState {
        ServerState::new("owner-gen".to_owned(), json!({}))
    }

    #[test]
    fn metrics_is_loopback_only() {
        let remote = SocketAddr::from(([192, 0, 2, 1], 4242));
        let (status, _, body) = route("GET /metrics HTTP/1.1", remote, &state());
        assert_eq!(status, 403);
        assert_eq!(
            body,
            json!({ "error": "metrics_loopback_only" }).to_string()
        );
    }

    #[test]
    fn metrics_serves_loopback_peers() {
        let loopback = SocketAddr::from(([127, 0, 0, 1], 4242));
        let (status, _, body) = route("GET /metrics HTTP/1.1", loopback, &state());
        assert_eq!(status, 200);
        assert!(body.contains("\"ok\":true"), "{body}");
        assert!(body.contains("\"ownerGeneration\":\"owner-gen\""), "{body}");
        assert!(body.contains("\"uptimeMs\":"), "{body}");
        assert!(body.contains("\"requestsTotal\":"), "{body}");
    }

    #[test]
    fn healthz_is_public_and_unknown_routes_are_404() {
        let remote = SocketAddr::from(([192, 0, 2, 1], 4242));
        let (status, _, body) = route("GET /healthz HTTP/1.1", remote, &state());
        assert_eq!(status, 200);
        assert_eq!(body, json!({ "ok": true }).to_string());

        let (status, _, body) = route("GET /nope HTTP/1.1", remote, &state());
        assert_eq!(status, 404);
        assert_eq!(body, json!({ "error": "not_found" }).to_string());
    }
}
