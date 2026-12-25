//! HTTP proxy for an authenticated browser-forward origin.

use crate::socket::PrivateClone as _;
use std::collections::HashSet;
use std::io::{Seek, SeekFrom, Write};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::sync::OnceLock;
use std::time::Duration;

use http_body_util::{BodyExt, Full};
use hyper::body::Bytes;
use hyper::client::conn::http1;
use hyper::header::{HeaderMap, HeaderName, HeaderValue};
use hyper::{Method, Request};
use hyper_util::rt::TokioIo;
use tokio::net::TcpStream;
use tokio::task::JoinHandle;

use crate::forward_registry::ForwardLifetime;
use crate::http_v3::V3Response;

const MAX_RESPONSE: usize = 32 * 1024 * 1024;
const MAX_REQUEST: usize = 32 * 1024 * 1024;
const MEMORY_LIMIT: usize = 256 * 1024;
const TIMEOUT: Duration = Duration::from_secs(30);
static RUNTIME: OnceLock<Result<tokio::runtime::Runtime, ()>> = OnceLock::new();
static ACTIVE: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(32);

fn runtime() -> Option<&'static tokio::runtime::Runtime> {
    RUNTIME
        .get_or_init(|| {
            tokio::runtime::Builder::new_multi_thread()
                .worker_threads(2)
                .max_blocking_threads(4)
                .thread_name("hostd-forward-http")
                .enable_all()
                .build()
                .map_err(|_| ())
        })
        .as_ref()
        .ok()
}

struct Driver(JoinHandle<()>);

impl Drop for Driver {
    fn drop(&mut self) {
        self.0.abort();
    }
}

pub(crate) fn hop_by_hop(name: &str) -> bool {
    name.starts_with("proxy-")
        || matches!(
            name,
            "connection" | "keep-alive" | "transfer-encoding" | "upgrade" | "te" | "trailer"
        )
}

pub(crate) fn reserved_header(name: &str) -> bool {
    name.get(.."x-poracode-".len())
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case("x-poracode-"))
}

pub(crate) fn reserved_cookie(crumb: &str) -> bool {
    let name = crumb.split_once('=').map_or(crumb, |(name, _)| name).trim();
    matches!(name, "__Host-poracode-forward" | "lc_forward" | "lc_relay")
}

fn valid_target(target: &str) -> bool {
    target.starts_with('/')
        && !target.starts_with("//")
        && !target.contains(['\\', '#'])
        && !target.bytes().any(|byte| byte <= 0x20 || byte == 0x7f)
}

fn connection_tokens(headers: &[(String, String)]) -> HashSet<String> {
    headers
        .iter()
        .filter(|(name, _)| name.eq_ignore_ascii_case("connection"))
        .flat_map(|(_, value)| value.split(','))
        .map(|name| name.trim().to_ascii_lowercase())
        .filter(|name| !name.is_empty())
        .collect()
}

fn request_headers(headers: &[(String, String)], port: u16) -> Result<HeaderMap, ()> {
    let connection = connection_tokens(headers);
    let mut result = HeaderMap::new();
    for (name, value) in headers {
        let lower = name.to_ascii_lowercase();
        if lower == "host"
            || lower == "content-length"
            || lower == "x-forwarded-for"
            || hop_by_hop(&lower)
            || connection.contains(&lower)
            || reserved_header(&lower)
        {
            continue;
        }
        let name = HeaderName::from_bytes(lower.as_bytes()).map_err(|_| ())?;
        if lower == "cookie" {
            let value = value
                .split(';')
                .map(str::trim)
                .filter(|crumb| !crumb.is_empty() && !reserved_cookie(crumb))
                .collect::<Vec<_>>()
                .join("; ");
            if !value.is_empty() {
                result.append(name, HeaderValue::from_str(&value).map_err(|_| ())?);
            }
        } else {
            result.append(name, HeaderValue::from_str(value).map_err(|_| ())?);
        }
    }
    result.insert(
        "host",
        HeaderValue::from_str(&format!("localhost:{port}")).map_err(|_| ())?,
    );
    Ok(result)
}

fn response_headers(headers: &HeaderMap) -> Vec<(String, String)> {
    let connection: HashSet<_> = headers
        .get_all("connection")
        .iter()
        .filter_map(|value| value.to_str().ok())
        .flat_map(|value| value.split(','))
        .map(|name| name.trim().to_ascii_lowercase())
        .collect();
    headers
        .iter()
        .filter_map(|(name, value)| {
            let name = name.as_str();
            let value = value.to_str().ok()?;
            if hop_by_hop(name)
                || reserved_header(name)
                || connection.contains(name)
                || matches!(name, "content-length" | "content-type" | "cache-control")
                || (name == "set-cookie" && reserved_cookie(value))
            {
                return None;
            }
            Some((name.to_owned(), value.to_owned()))
        })
        .collect()
}

fn failure() -> V3Response {
    V3Response::error(
        502,
        "forward_unreachable",
        "Bad Gateway: the forwarded dev server is not reachable.",
    )
}

fn revoked() -> V3Response {
    V3Response::error(410, "forward_closed", "The forward is closed.")
}

/// Proxies a request after the caller has authenticated the exact child origin
/// and acquired its live forward. No ambient proxy, redirect or DNS is used.
pub(crate) fn proxy_http(
    lifetime: &ForwardLifetime,
    method: &str,
    raw_target: &str,
    headers: &[(String, String)],
    body: Bytes,
) -> V3Response {
    if lifetime.is_revoked() {
        return revoked();
    }
    if !valid_target(raw_target) || body.len() > MAX_REQUEST {
        return V3Response::error(400, "invalid_forward_request", "Invalid forward request.");
    }
    let Ok(method) = method.parse::<Method>() else {
        return V3Response::error(400, "invalid_forward_request", "Invalid forward method.");
    };
    if method == Method::CONNECT {
        return V3Response::error(405, "method_not_allowed", "Unsupported forward method.");
    }
    let Ok(headers) = request_headers(headers, lifetime.target_port()) else {
        return V3Response::error(400, "invalid_forward_request", "Invalid forward headers.");
    };
    let Ok(_permit) = ACTIVE.try_acquire() else {
        return V3Response::error(503, "forward_busy", "Too many forwarded requests.");
    };
    let Some(runtime) = runtime() else {
        return failure();
    };
    let lifetime_owned = lifetime.clone();
    let target = raw_target.to_owned();

    let (tx, rx) = std::sync::mpsc::sync_channel(1);
    let task = runtime.spawn(async move {
        let result = tokio::select! {
            biased;
            _ = lifetime_owned.revoked() => revoked(),
            result = tokio::time::timeout(TIMEOUT, exchange(&lifetime_owned, method, target, headers, body)) => {
                match result {
                    Ok(Ok(response)) => response,
                    _ => failure(),
                }
            }
        };
        let _ = tx.send(result);
    });
    let response = match rx.recv_timeout(TIMEOUT + Duration::from_secs(2)) {
        Ok(response) => response,
        Err(_) => {
            task.abort();
            failure()
        }
    };
    if lifetime.is_revoked() {
        revoked()
    } else {
        response
    }
}

async fn start_exchange(
    lifetime: &ForwardLifetime,
    method: Method,
    target: String,
    headers: HeaderMap,
    body: Bytes,
) -> Result<
    (
        hyper::Response<hyper::body::Incoming>,
        Driver,
        crate::forward_registry::ForwardSocketGuard,
    ),
    (),
> {
    let port = lifetime.target_port();
    let shadowed = lifetime.shadowed_loopback();
    let mut socket = None;
    for ip in [
        IpAddr::V4(Ipv4Addr::LOCALHOST),
        IpAddr::V6(Ipv6Addr::LOCALHOST),
    ] {
        if Some(ip) == shadowed {
            continue;
        }
        if let Ok(Ok(stream)) = tokio::time::timeout(
            Duration::from_secs(3),
            TcpStream::connect(SocketAddr::new(ip, port)),
        )
        .await
        {
            socket = Some(stream);
            break;
        }
    }
    let socket = socket.ok_or(())?.into_std().map_err(|_| ())?;
    let guard = lifetime.register_socket(&socket).map_err(|_| ())?;
    let socket = TcpStream::from_std(socket).map_err(|_| ())?;
    let (mut sender, connection) = http1::handshake(TokioIo::new(socket))
        .await
        .map_err(|_| ())?;
    let driver = Driver(tokio::spawn(async move {
        let _ = connection.await;
    }));
    let mut request = Request::builder()
        .method(method)
        .uri(target)
        .body(Full::new(body))
        .map_err(|_| ())?;
    *request.headers_mut() = headers;
    let response = sender.send_request(request).await.map_err(|_| ())?;
    if response.status() == hyper::StatusCode::SWITCHING_PROTOCOLS {
        return Err(());
    }
    Ok((response, driver, guard))
}

async fn exchange(
    lifetime: &ForwardLifetime,
    method: Method,
    target: String,
    headers: HeaderMap,
    body: Bytes,
) -> Result<V3Response, ()> {
    let head = method == Method::HEAD;
    let (response, _driver, _guard) =
        start_exchange(lifetime, method, target, headers, body).await?;
    let status = response.status().as_u16();
    let headers = response.headers();
    let content_type = headers
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("application/octet-stream")
        .to_owned();
    let cache_control = headers
        .get("cache-control")
        .and_then(|v| v.to_str().ok())
        .map(Into::into);
    let head_length = if head {
        headers
            .get("content-length")
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.parse::<usize>().ok())
    } else {
        None
    };
    let out_headers = response_headers(headers);
    let mut incoming = response.into_body();
    let mut bytes = Vec::new();
    let mut spool: Option<std::fs::File> = None;
    let mut length = 0usize;
    while let Some(frame) = incoming.frame().await {
        let frame = frame.map_err(|_| ())?;
        let Ok(data) = frame.into_data() else {
            continue;
        };
        length = length
            .checked_add(data.len())
            .filter(|n| *n <= MAX_RESPONSE)
            .ok_or(())?;
        if spool.is_none() && length > MEMORY_LIMIT {
            let mut file = tempfile::tempfile().map_err(|_| ())?;
            file.write_all(&bytes).map_err(|_| ())?;
            bytes.clear();
            spool = Some(file);
        }
        if let Some(file) = &mut spool {
            file.write_all(&data).map_err(|_| ())?;
        } else {
            bytes.extend_from_slice(&data);
        }
    }
    if let Some(file) = &mut spool {
        file.seek(SeekFrom::Start(0)).map_err(|_| ())?;
    }
    Ok(V3Response {
        status,
        content_type,
        body: bytes,
        file: spool
            .map(|file| std::sync::Arc::new(crate::http_v3::ResponseFile { file, guard: None })),
        content_length: Some(head_length.unwrap_or(length)),
        cache_control,
        headers: out_headers,
    })
}

enum StreamPart {
    Head(Vec<u8>),
    Data(Bytes),
    End { chunked: bool },
    Failed,
}

fn streaming_head(
    response: &hyper::Response<hyper::body::Incoming>,
    head: bool,
) -> (Vec<u8>, bool) {
    let status = response.status();
    let no_body = head
        || status == hyper::StatusCode::NO_CONTENT
        || status == hyper::StatusCode::NOT_MODIFIED;
    let mut output = format!(
        "HTTP/1.1 {} {}\r\n",
        status.as_u16(),
        status.canonical_reason().unwrap_or("")
    );
    let headers = response.headers();
    for (name, value) in response_headers(headers) {
        output.push_str(&format!("{name}: {value}\r\n"));
    }
    for name in ["content-type", "cache-control"] {
        for value in headers.get_all(name) {
            if let Ok(value) = value.to_str() {
                output.push_str(&format!("{name}: {value}\r\n"));
            }
        }
    }
    if no_body {
        if (head || status == hyper::StatusCode::NOT_MODIFIED)
            && let Some(length) = headers.get("content-length").and_then(|v| v.to_str().ok())
            && length.bytes().all(|b| b.is_ascii_digit())
            && !length.is_empty()
        {
            output.push_str(&format!("content-length: {length}\r\n"));
        }
    } else {
        output.push_str("Transfer-Encoding: chunked\r\n");
    }
    output.push_str("Connection: close\r\n\r\n");
    (output.into_bytes(), no_body)
}

async fn stream_exchange(
    client: &TcpStream,
    lifetime: &ForwardLifetime,
    method: Method,
    target: String,
    headers: HeaderMap,
    body: Bytes,
    output: &tokio::sync::mpsc::Sender<StreamPart>,
) -> Result<(), ()> {
    let head = method == Method::HEAD;
    let (response, _driver, _guard) = tokio::time::timeout(
        TIMEOUT,
        start_exchange(lifetime, method, target, headers, body),
    )
    .await
    .map_err(|_| ())??;
    let (header, no_body) = streaming_head(&response, head);
    output
        .send(StreamPart::Head(header))
        .await
        .map_err(|_| ())?;
    if !no_body {
        let mut incoming = response.into_body();
        let mut probe = [0u8; 1];
        let mut watch_client = true;
        let mut half_closed = false;
        loop {
            let frame = if half_closed {
                tokio::time::timeout(TIMEOUT, incoming.frame())
                    .await
                    .map_err(|_| ())?
            } else {
                tokio::select! {
                    ready = client.peek(&mut probe), if watch_client => {
                        // FIN closes only the request side. Bound idle time while
                        // continuing to deliver the response to a half-closed peer.
                        half_closed = ready.map_err(|_| ())? == 0;
                        watch_client = false;
                        continue;
                    }
                    frame = incoming.frame() => frame,
                }
            };
            let Some(frame) = frame else { break };
            let frame = frame.map_err(|_| ())?;
            let Ok(data) = frame.into_data() else {
                continue;
            };
            let mut offset = 0;
            while offset < data.len() {
                let end = (offset + 64 * 1024).min(data.len());
                output
                    .send(StreamPart::Data(data.slice(offset..end)))
                    .await
                    .map_err(|_| ())?;
                offset = end;
            }
        }
    }
    output
        .send(StreamPart::End { chunked: !no_body })
        .await
        .map_err(|_| ())
}

pub(crate) fn stream_write(
    client: &mut crate::http::Connection,
    mut bytes: &[u8],
) -> std::io::Result<()> {
    let deadline = std::time::Instant::now() + Duration::from_secs(15);
    while !bytes.is_empty() {
        match client.write(bytes) {
            Ok(0) => return Err(std::io::ErrorKind::WriteZero.into()),
            Ok(count) => bytes = &bytes[count..],
            Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                if std::time::Instant::now() >= deadline {
                    return Err(std::io::ErrorKind::TimedOut.into());
                }
                crate::http::wait_socket(client.socket(), true, Some(deadline))?;
            }
            Err(error) => return Err(error),
        }
    }
    loop {
        match client.flush() {
            Ok(()) => return Ok(()),
            Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                if std::time::Instant::now() >= deadline {
                    return Err(std::io::ErrorKind::TimedOut.into());
                }
                crate::http::wait_socket(client.socket(), true, Some(deadline))?;
            }
            Err(error) => return Err(error),
        }
    }
}

/// Streams a direct browser request with bounded backpressure. Errors are
/// returned only before writing any response bytes.
pub(crate) fn stream_http(
    lifetime: &ForwardLifetime,
    method: &str,
    raw_target: String,
    raw_headers: Vec<(String, String)>,
    body: Bytes,
    client: &mut crate::http::Connection,
) -> Result<(), V3Response> {
    if lifetime.is_revoked() {
        return Err(revoked());
    }
    if !valid_target(&raw_target) || body.len() > MAX_REQUEST {
        return Err(V3Response::error(
            400,
            "invalid_forward_request",
            "Invalid forward request.",
        ));
    }
    let method = method.parse::<Method>().map_err(|_| {
        V3Response::error(400, "invalid_forward_request", "Invalid forward method.")
    })?;
    if method == Method::CONNECT {
        return Err(V3Response::error(
            405,
            "method_not_allowed",
            "Unsupported forward method.",
        ));
    }
    let headers = request_headers(&raw_headers, lifetime.target_port()).map_err(|_| {
        V3Response::error(400, "invalid_forward_request", "Invalid forward headers.")
    })?;
    let permit = ACTIVE
        .try_acquire()
        .map_err(|_| V3Response::error(503, "forward_busy", "Too many forwarded requests."))?;
    let runtime = runtime().ok_or_else(failure)?;
    let socket = client.socket().try_clone_private().map_err(|_| failure())?;
    let _client_guard = lifetime.register_socket(&socket).map_err(|_| revoked())?;
    client.set_nonblocking(true).map_err(|_| failure())?;
    let (tx, mut rx) = tokio::sync::mpsc::channel(4);
    let lifetime_owned = lifetime.clone();
    drop(raw_headers);

    let task = Driver(runtime.spawn(async move {
        let _permit = permit;
        let Ok(socket) = TcpStream::from_std(socket) else {
            let _ = tx.send(StreamPart::Failed).await;
            return;
        };
        tokio::select! {
            biased;
            _ = lifetime_owned.revoked() => {},
            _ = tx.closed() => {},
            result = stream_exchange(&socket, &lifetime_owned, method, raw_target, headers, body, &tx) => {
                if result.is_err() {
                    let _ = tx.send(StreamPart::Failed).await;
                }
            }
        }
    }));
    let head = match rx.blocking_recv() {
        Some(StreamPart::Head(head)) if !lifetime.is_revoked() => head,
        _ => {
            drop(task);
            let _ = client.set_nonblocking(false);
            return Err(if lifetime.is_revoked() {
                revoked()
            } else {
                failure()
            });
        }
    };
    // From here on, never emit a second HTTP response after a partial write.
    if stream_write(client, &head).is_err() {
        let _ = client.shutdown(std::net::Shutdown::Both);
        return Ok(());
    }
    while let Some(part) = rx.blocking_recv() {
        let written = match part {
            StreamPart::Data(data) => {
                let prefix = format!("{:x}\r\n", data.len());
                stream_write(client, prefix.as_bytes())
                    .and_then(|()| stream_write(client, &data))
                    .and_then(|()| stream_write(client, b"\r\n"))
            }
            StreamPart::End { chunked } => {
                if chunked {
                    let _ = stream_write(client, b"0\r\n\r\n");
                }
                let deadline = std::time::Instant::now() + Duration::from_secs(15);
                loop {
                    match client.close_http() {
                        Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
                        Err(error)
                            if error.kind() == std::io::ErrorKind::WouldBlock
                                && std::time::Instant::now() < deadline
                                && crate::http::wait_socket(
                                    client.socket(),
                                    true,
                                    Some(deadline),
                                )
                                .is_ok() =>
                        {
                            continue;
                        }
                        _ => break,
                    }
                }
                return Ok(());
            }
            StreamPart::Failed | StreamPart::Head(_) => break,
        };
        if written.is_err() {
            break;
        }
    }
    let _ = client.shutdown(std::net::Shutdown::Both);
    Ok(())
}

#[cfg(test)]
mod tests {
    #![allow(clippy::expect_used)]

    use super::*;

    #[test]
    fn filters_credentials_and_hop_headers_in_both_directions() {
        let headers = vec![
            ("Host".into(), "untrusted".into()),
            ("Connection".into(), "x-private".into()),
            ("X-Private".into(), "secret".into()),
            ("X-Poracode-Forward-Key".into(), "secret".into()),
            ("X-Poracode-Relay-Request".into(), "secret".into()),
            (
                "X-Poracode-Environment-Authorization".into(),
                "secret".into(),
            ),
            ("X-Poracode-Token".into(), "secret".into()),
            ("X-Forwarded-For".into(), "secret".into()),
            (
                "Cookie".into(),
                "app=ok; __Host-poracode-forward=secret; lc_relay=x; lc_forward=y".into(),
            ),
        ];
        let result = request_headers(&headers, 1234).expect("headers");
        assert_eq!(result["host"], "localhost:1234");
        assert_eq!(result["cookie"], "app=ok");
        assert!(!result.contains_key("x-private"));
        assert!(!result.contains_key("x-poracode-forward-key"));
        assert!(!result.contains_key("x-poracode-relay-request"));
        assert!(!result.contains_key("x-poracode-environment-authorization"));
        assert!(!result.contains_key("x-poracode-token"));
        assert!(!result.contains_key("x-forwarded-for"));
        let mut response = HeaderMap::new();
        response.append(
            "set-cookie",
            HeaderValue::from_static("__Host-poracode-forward=bad; Path=/"),
        );
        response.append("set-cookie", HeaderValue::from_static("app=ok; Path=/"));
        response.insert("connection", HeaderValue::from_static("x-private"));
        response.insert("x-private", HeaderValue::from_static("secret"));
        response.insert(
            "x-poracode-relay-request",
            HeaderValue::from_static("secret"),
        );
        response.insert(
            "x-poracode-environment-authorization",
            HeaderValue::from_static("secret"),
        );
        assert_eq!(
            response_headers(&response),
            vec![("set-cookie".into(), "app=ok; Path=/".into())]
        );
    }

    #[test]
    fn loopback_proxy_filters_headers_and_spools_large_responses() {
        use std::io::{Read, Write};
        let listener = std::net::TcpListener::bind(("127.0.0.1", 0)).expect("listen");
        let port = listener.local_addr().expect("address").port();
        let server = std::thread::spawn(move || {
            let (mut socket, _) = listener.accept().expect("accept");
            socket.set_read_timeout(Some(TIMEOUT)).expect("timeout");
            let mut request = Vec::new();
            let mut byte = [0];
            while !request.ends_with(b"\r\n\r\n") {
                socket.read_exact(&mut byte).expect("request");
                request.push(byte[0]);
                assert!(request.len() < 16384);
            }
            let request = String::from_utf8(request).expect("headers");
            assert!(request.starts_with("GET /app?q=1 HTTP/1.1\r\n"));
            assert!(
                request
                    .to_ascii_lowercase()
                    .contains(&format!("host: localhost:{port}"))
            );
            assert!(request.contains("app=ok"));
            assert!(!request.contains("secret"));
            let body = vec![b'x'; MEMORY_LIMIT + 1];
            write!(socket, "HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: {}\r\nSet-Cookie: __Host-poracode-forward=secret\r\nSet-Cookie: app=ok\r\nConnection: close\r\n\r\n", body.len()).expect("response head");
            socket.write_all(&body).expect("response body");
        });
        let lifetime = ForwardLifetime::for_test(port);
        let response = proxy_http(
            &lifetime,
            "GET",
            "/app?q=1",
            &[
                (
                    "Cookie".into(),
                    "app=ok; __Host-poracode-forward=secret".into(),
                ),
                ("X-Poracode-Forward-Key".into(), "secret".into()),
                ("X-Poracode-Relay-Request".into(), "secret".into()),
                (
                    "X-Poracode-Environment-Authorization".into(),
                    "secret".into(),
                ),
                ("X-Forwarded-For".into(), "secret".into()),
                ("X-Poracode-Relay-Request".into(), "secret".into()),
                (
                    "X-Poracode-Environment-Authorization".into(),
                    "secret".into(),
                ),
                ("X-Poracode-Token".into(), "secret".into()),
                ("X-Forwarded-For".into(), "secret".into()),
            ],
            Bytes::new(),
        );
        server.join().expect("server");
        assert_eq!(response.status, 200);
        assert!(response.body.is_empty());
        assert_eq!(response.content_length, Some(MEMORY_LIMIT + 1));
        assert!(
            response
                .headers
                .iter()
                .any(|(name, value)| name == "set-cookie" && value == "app=ok")
        );
        assert!(
            !response
                .headers
                .iter()
                .any(|(_, value)| value.contains("secret"))
        );
        let mut bytes = Vec::new();
        response
            .file
            .expect("spool")
            .file
            .try_clone()
            .expect("spool handle")
            .read_to_end(&mut bytes)
            .expect("read spool");
        assert_eq!(bytes.len(), MEMORY_LIMIT + 1);
    }

    #[test]
    fn revoked_forward_never_dials() {
        let listener = std::net::TcpListener::bind(("127.0.0.1", 0)).expect("listen");
        let lifetime = ForwardLifetime::for_test(listener.local_addr().expect("address").port());
        lifetime.revoke_for_test();
        assert_eq!(
            proxy_http(&lifetime, "GET", "/", &[], Bytes::new()).status,
            410
        );
        listener.set_nonblocking(true).expect("nonblocking");
        assert_eq!(
            listener.accept().expect_err("no connection").kind(),
            std::io::ErrorKind::WouldBlock
        );
    }

    #[test]
    fn accepts_only_origin_form_targets() {
        assert!(valid_target("/app?q=1"));
        for target in [
            "//evil.test/",
            "http://evil.test/",
            "/a\\b",
            "/a#b",
            "/a\r\nb",
        ] {
            assert!(!valid_target(target));
        }
    }
}
