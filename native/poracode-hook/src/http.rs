//! Minimal loopback HTTP/1.1 POST.
//!
//! The hook ingress always listens on `127.0.0.1`. A bare `std::net::TcpStream`
//! avoids a TLS/HTTP stack, which keeps startup and binary size at the level of
//! a few milliseconds — the whole point of the Rust forwarder.

use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpStream, ToSocketAddrs};
use std::time::Duration;

/// Production request timeout, matching `poracode-hook-runtime.mjs`.
pub const POST_TIMEOUT: Duration = Duration::from_millis(2000);
/// Production retry backoff, matching `poracode-hook-runtime.mjs`.
pub const RETRY_BACKOFF: Duration = Duration::from_millis(50);
/// Production attempt count, matching `poracode-hook-runtime.mjs`.
pub const ATTEMPTS: usize = 2;

/// Result of one or more POST attempts.
#[derive(Debug, Clone)]
pub struct PostOutcome {
    /// Request reached a success status (`2xx` or `426`).
    pub ok: bool,
    /// Last HTTP status, when a response arrived.
    pub status: Option<u16>,
    /// Last transport/protocol error, when no success status arrived.
    pub error: Option<String>,
}

impl PostOutcome {
    fn failure(error: impl Into<String>) -> Self {
        Self {
            ok: false,
            status: None,
            error: Some(error.into()),
        }
    }
}

struct ParsedHttpUrl {
    authority: String,
    path: String,
}

fn parse_http_url(url: &str) -> Result<ParsedHttpUrl, String> {
    if url.starts_with("https://") {
        return Err("https hook ingress is not supported by the native forwarder".into());
    }
    let rest = url
        .strip_prefix("http://")
        .ok_or_else(|| "hook URL must start with http://".to_string())?;
    let (authority, path) = match rest.find('/') {
        Some(index) => (&rest[..index], &rest[index..]),
        None => (rest, "/"),
    };
    if authority.is_empty() {
        return Err("hook URL is missing a host".into());
    }
    Ok(ParsedHttpUrl {
        authority: authority.into(),
        path: path.into(),
    })
}

/// POST `body` once. Success is any `2xx` status or `426 Upgrade Required`,
/// matching the supervisor hook ingress contract.
pub fn post_once(url: &str, secret: &str, body: &str, timeout: Duration) -> PostOutcome {
    if url.contains(['\r', '\n']) || secret.contains(['\r', '\n']) {
        return PostOutcome::failure("invalid hook request");
    }
    let Ok(parsed) = parse_http_url(url) else {
        return PostOutcome::failure("invalid hook URL");
    };
    let Ok(mut addresses) = parsed.authority.to_socket_addrs() else {
        return PostOutcome::failure("hook host did not resolve");
    };
    let Some(address) = addresses.next() else {
        return PostOutcome::failure("hook host did not resolve");
    };
    let Ok(mut stream) = TcpStream::connect_timeout(&address, timeout) else {
        return PostOutcome::failure("hook connection failed");
    };
    if stream.set_write_timeout(Some(timeout)).is_err()
        || stream.set_read_timeout(Some(timeout)).is_err()
    {
        return PostOutcome::failure("hook socket timeout setup failed");
    }
    let request = format!(
        "POST {path} HTTP/1.1\r\nHost: {authority}\r\nContent-Type: application/json\r\nAuthorization: Bearer {secret}\r\nContent-Length: {length}\r\nConnection: close\r\n\r\n{body}",
        path = parsed.path,
        authority = parsed.authority,
        length = body.len(),
        body = body,
    );
    if stream.write_all(request.as_bytes()).is_err() {
        return PostOutcome::failure("hook request write failed");
    }
    let mut reader = BufReader::new(stream.take(8192));
    let mut status_line = String::new();
    if reader.read_line(&mut status_line).is_err() {
        return PostOutcome::failure("hook response timeout");
    }
    if !status_line.ends_with('\n') {
        return PostOutcome::failure("missing or oversized hook response status");
    }
    let mut parts = status_line.split_whitespace();
    if !matches!(parts.next(), Some("HTTP/1.0" | "HTTP/1.1")) {
        return PostOutcome::failure("hook response was not HTTP");
    }
    let status = parts.next().and_then(|code| code.parse::<u16>().ok());
    match status {
        Some(status) if (200..300).contains(&status) || status == 426 => PostOutcome {
            ok: true,
            status: Some(status),
            error: None,
        },
        Some(status) => PostOutcome {
            ok: false,
            status: Some(status),
            error: Some(format!("HTTP {status}")),
        },
        None => PostOutcome::failure("hook response was not HTTP"),
    }
}

/// POST with the runtime's retry contract: `attempts` tries, `backoff` between
/// failures, and success for `2xx` or `426`.
pub fn post_with_retry(
    url: &str,
    secret: &str,
    body: &str,
    attempts: usize,
    backoff: Duration,
    timeout: Duration,
) -> PostOutcome {
    let mut last = PostOutcome::failure("no attempt was made");
    for attempt in 0..attempts.max(1) {
        last = post_once(url, secret, body, timeout);
        if last.ok {
            return last;
        }
        if attempt + 1 < attempts {
            std::thread::sleep(backoff);
        }
    }
    last
}
