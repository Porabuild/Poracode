use crate::socket::PrivateClone as _;
use std::collections::{HashMap, HashSet};
use std::net::TcpStream;
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

use http_body_util::{BodyExt, Full};
use hyper::body::Bytes;
use hyper::client::conn::http1;
use hyper::header::{HeaderMap, HeaderName, HeaderValue};
use hyper::{Method, Request, Uri};
use hyper_util::rt::TokioIo;

use crate::http_v3::V3Response;

use super::{
    MAX_PROXY_RESPONSE_BYTES, ORDINARY_PROXY_RESPONSE_BYTES, PROXY_IO_TIMEOUT, is_hop_by_hop,
    upstream_host_header,
};

static RUNTIME: OnceLock<Result<tokio::runtime::Runtime, ()>> = OnceLock::new();
static ACTIVE: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(MAX_EXCHANGES);
/// Responses past [`ORDINARY_PROXY_RESPONSE_BYTES`] buffered at once.
static LARGE: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(2);
static PER_CHILD: OnceLock<Mutex<HashMap<String, usize>>> = OnceLock::new();
const MAX_EXCHANGES: usize = 16;
/// One stalled child leaves the rest of the slots to its siblings.
const MAX_EXCHANGES_PER_CHILD: usize = 12;

/// How long one proxied exchange may take. A slow link is bounded by progress,
/// not by the size of what it carries; every wait still has a fixed end.
#[derive(Clone, Copy)]
struct Deadlines {
    /// Sending the request and waiting for the child's response head.
    head: Duration,
    /// Longest silence between two parts of the response body.
    idle: Duration,
    /// The whole response body.
    body: Duration,
}

impl Deadlines {
    /// The head wait outlasts the longest wait a client asks for: a long read
    /// (`LONG_REMOTE_REQUEST_TIMEOUT_MS`, 5 min) or a long command such as a
    /// provider update (`AGENT_UPDATE_REQUEST_TIMEOUT_MS`, 40 min).
    fn for_method(method: &Method) -> Self {
        let head = if matches!(*method, Method::GET | Method::HEAD) {
            Duration::from_secs(6 * 60)
        } else {
            Duration::from_secs(41 * 60)
        };
        Self {
            head,
            idle: Duration::from_secs(60),
            body: Duration::from_secs(10 * 60),
        }
    }
}

struct ChildSlot(String);

impl ChildSlot {
    fn acquire(child: &str) -> Option<Self> {
        let mut held = PER_CHILD
            .get_or_init(Mutex::default)
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let count = held.entry(child.to_owned()).or_insert(0);
        if *count >= MAX_EXCHANGES_PER_CHILD {
            return None;
        }
        *count += 1;
        Some(Self(child.to_owned()))
    }
}

impl Drop for ChildSlot {
    fn drop(&mut self) {
        let mut held = PER_CHILD
            .get_or_init(Mutex::default)
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Some(count) = held.get_mut(&self.0) {
            *count -= 1;
            if *count == 0 {
                held.remove(&self.0);
            }
        }
    }
}

fn busy() -> V3Response {
    let mut response = V3Response::error(
        503,
        "environment_proxy_busy",
        "Too many environment requests.",
    );
    response.headers.push(("retry-after".into(), "1".into()));
    response
}

/// Poracode's own request headers a child may see. The others carry this host's
/// credentials and relay routing.
const CHILD_REQUEST_HEADERS: [&str; 3] = [
    "x-poracode-protocol-version",
    "x-poracode-command-id",
    "x-poracode-project-command-result",
];

fn unreachable() -> V3Response {
    V3Response::error(
        502,
        "environment_proxy_unreachable",
        "Failed to reach child environment endpoint.",
    )
}

fn request_headers(
    headers: &[(String, String)],
    host: &str,
    authorization: Option<&str>,
) -> Result<HeaderMap, ()> {
    let connection: HashSet<_> = headers
        .iter()
        .filter(|(name, _)| name.eq_ignore_ascii_case("connection"))
        .flat_map(|(_, value)| value.split(','))
        .map(|name| name.trim().to_ascii_lowercase())
        .collect();
    let mut result = HeaderMap::new();
    for (name, value) in headers {
        let lower = name.to_ascii_lowercase();
        if matches!(
            lower.as_str(),
            "host"
                | "cookie"
                | "origin"
                | "referer"
                | "accept-encoding"
                | "authorization"
                | "content-length"
        ) || is_hop_by_hop(&lower)
            || connection.contains(&lower)
            || (lower.starts_with("x-poracode-")
                && !CHILD_REQUEST_HEADERS.contains(&lower.as_str()))
        {
            continue;
        }
        result.append(
            HeaderName::from_bytes(lower.as_bytes()).map_err(|_| ())?,
            HeaderValue::from_str(value).map_err(|_| ())?,
        );
    }
    result.insert("host", HeaderValue::from_str(host).map_err(|_| ())?);
    result.insert("accept-encoding", HeaderValue::from_static("identity"));
    if let Some(value) = authorization {
        result.insert(
            "authorization",
            HeaderValue::from_str(value).map_err(|_| ())?,
        );
    }
    Ok(result)
}

struct Driver(tokio::task::JoinHandle<()>);

impl Drop for Driver {
    fn drop(&mut self) {
        self.0.abort();
    }
}

async fn perform(
    socket: TcpStream,
    method: Method,
    target: String,
    headers: HeaderMap,
    body: Bytes,
    response_limit: usize,
    deadlines: Deadlines,
) -> V3Response {
    let deadline = tokio::time::Instant::now() + PROXY_IO_TIMEOUT;
    let Ok(socket) = tokio::net::TcpStream::from_std(socket) else {
        return unreachable();
    };
    let Ok(Ok((mut sender, connection))) =
        tokio::time::timeout_at(deadline, http1::handshake(TokioIo::new(socket))).await
    else {
        return unreachable();
    };
    let _driver = Driver(tokio::spawn(async move {
        let _ = connection.await;
    }));
    let Ok(mut request) = Request::builder()
        .method(method)
        .uri(target)
        .body(Full::new(body))
    else {
        return unreachable();
    };
    *request.headers_mut() = headers;
    let Ok(Ok(response)) = tokio::time::timeout(deadlines.head, sender.send_request(request)).await
    else {
        return unreachable();
    };
    let status = response.status().as_u16();
    if matches!(status, 301 | 302 | 303 | 307 | 308) {
        return V3Response::error(
            502,
            "environment_proxy_redirect_refused",
            "Child environment returned a redirect, which the proxy refuses.",
        );
    }
    let headers = response.headers();
    let connection: HashSet<_> = headers
        .get_all("connection")
        .iter()
        .filter_map(|value| value.to_str().ok())
        .flat_map(|value| value.split(','))
        .map(|name| name.trim().to_ascii_lowercase())
        .collect();
    let mut content_type = "application/octet-stream".to_owned();
    let mut out_headers = Vec::new();
    for (name, value) in headers {
        let name = name.as_str();
        let Ok(value) = value.to_str() else { continue };
        if is_hop_by_hop(name)
            || connection.contains(name)
            || name.starts_with("access-control-")
            || matches!(name, "location" | "content-length" | "set-cookie")
            || (name.starts_with("x-poracode-") && name != "x-poracode-media-expires-at")
        {
            continue;
        }
        if name == "content-type" {
            content_type = value.to_owned();
        } else {
            out_headers.push((name.to_owned(), value.to_owned()));
        }
    }
    let mut incoming = response.into_body();
    let mut bytes = Vec::new();
    let body_end = tokio::time::Instant::now() + deadlines.body;
    let mut large = None;
    loop {
        let next = body_end.min(tokio::time::Instant::now() + deadlines.idle);
        match tokio::time::timeout_at(next, incoming.frame()).await {
            Ok(Some(Ok(frame))) => {
                if let Ok(data) = frame.into_data() {
                    if data.len() > response_limit.saturating_sub(bytes.len()) {
                        return V3Response::error(
                            502,
                            "environment_proxy_too_large",
                            "Child environment response exceeded size limit.",
                        );
                    }
                    if large.is_none() && bytes.len() + data.len() > ORDINARY_PROXY_RESPONSE_BYTES {
                        let Ok(permit) = LARGE.try_acquire() else {
                            return busy();
                        };
                        large = Some(permit);
                    }
                    bytes.extend_from_slice(&data);
                }
            }
            Ok(None) => break,
            _ => {
                return V3Response::error(
                    502,
                    "environment_proxy_read_failed",
                    "Failed reading child environment response.",
                );
            }
        }
    }
    V3Response {
        status,
        file: None,
        content_type,
        body: bytes,
        content_length: None,
        cache_control: Some("no-store".into()),
        headers: out_headers,
    }
}

pub(super) fn exchange(
    socket: TcpStream,
    method: &str,
    target: &str,
    headers: &[(String, String)],
    body: Bytes,
    child_authorization: Option<&str>,
) -> V3Response {
    let method = match method.to_ascii_uppercase().as_str() {
        "GET" => Method::GET,
        "HEAD" => Method::HEAD,
        "DELETE" => Method::DELETE,
        "POST" => Method::POST,
        "PUT" => Method::PUT,
        "PATCH" => Method::PATCH,
        other => {
            return V3Response::error(
                405,
                "method_not_allowed",
                &format!("Unsupported proxy method {other}."),
            );
        }
    };
    let Ok(uri) = target.parse::<Uri>() else {
        return unreachable();
    };
    let Some(authority) = uri.authority() else {
        return unreachable();
    };
    if uri.scheme_str() != Some("http") || authority.as_str().contains('@') {
        return unreachable();
    }
    let host = upstream_host_header(authority.host(), authority.port_u16().unwrap_or(80), false);
    let response_limit = if uri.path() == "/api/files/media"
        && headers.iter().any(|(name, value)| {
            name.eq_ignore_ascii_case("range") && value.trim().eq_ignore_ascii_case("bytes=0-0")
        }) {
        1
    } else {
        MAX_PROXY_RESPONSE_BYTES
    };
    let Ok(headers) = request_headers(headers, &host, child_authorization) else {
        return unreachable();
    };
    let target = uri
        .path_and_query()
        .map_or("/", |path| path.as_str())
        .to_owned();
    let Ok(_permit) = ACTIVE.try_acquire() else {
        return busy();
    };
    // Each child is reached through its own loopback tunnel port.
    let Some(_slot) = ChildSlot::acquire(&host) else {
        return busy();
    };
    let deadlines = Deadlines::for_method(&method);
    let Some(runtime) = RUNTIME
        .get_or_init(|| {
            tokio::runtime::Builder::new_multi_thread()
                .worker_threads(2)
                .thread_name("environment-http")
                .enable_all()
                .build()
                .map_err(|_| ())
        })
        .as_ref()
        .ok()
    else {
        return unreachable();
    };
    if socket.set_nonblocking(true).is_err() {
        return unreachable();
    }

    let (tx, rx) = std::sync::mpsc::sync_channel(1);
    let task = runtime.spawn(async move {
        let _ = tx.send(
            perform(
                socket,
                method,
                target,
                headers,
                body,
                response_limit,
                deadlines,
            )
            .await,
        );
    });
    match rx
        .recv_timeout(PROXY_IO_TIMEOUT + deadlines.head + deadlines.body + Duration::from_secs(1))
    {
        Ok(response) => response,
        Err(_) => {
            task.abort();
            unreachable()
        }
    }
}

enum MediaPart {
    Head(Vec<u8>),
    Data(Bytes),
    End { chunked: bool },
    Error(V3Response),
}

async fn media_exchange(
    socket: TcpStream,
    method: Method,
    target: String,
    headers: HeaderMap,
    body: Bytes,
    cors_headers: &[(String, String)],
    output: &tokio::sync::mpsc::Sender<MediaPart>,
) -> Result<(), ()> {
    let head_request = method == Method::HEAD;
    let deadline = tokio::time::Instant::now() + PROXY_IO_TIMEOUT;
    let socket = tokio::net::TcpStream::from_std(socket).map_err(|_| ())?;
    let (mut sender, connection) =
        tokio::time::timeout_at(deadline, http1::handshake(TokioIo::new(socket)))
            .await
            .map_err(|_| ())?
            .map_err(|_| ())?;
    let _driver = Driver(tokio::spawn(async move {
        let _ = connection.await;
    }));
    let mut request = Request::builder()
        .method(method)
        .uri(target)
        .body(Full::new(body))
        .map_err(|_| ())?;
    *request.headers_mut() = headers;
    let response = tokio::time::timeout_at(deadline, sender.send_request(request))
        .await
        .map_err(|_| ())?
        .map_err(|_| ())?;
    let status = response.status();
    if status.is_redirection() {
        output
            .send(MediaPart::Error(V3Response::error(
                502,
                "environment_proxy_redirect_refused",
                "Child environment returned a redirect, which the proxy refuses.",
            )))
            .await
            .map_err(|_| ())?;
        return Ok(());
    }
    let headers = response.headers();
    if !status.is_success() {
        let mut error = V3Response::error(
            status.as_u16(),
            "environment_media_failed",
            "Child media request failed.",
        );
        if status == hyper::StatusCode::RANGE_NOT_SATISFIABLE
            && let Some(range) = headers.get("content-range").and_then(|v| v.to_str().ok())
            && range
                .strip_prefix("bytes */")
                .is_some_and(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()))
        {
            error.headers.push(("content-range".into(), range.into()));
        }
        output.send(MediaPart::Error(error)).await.map_err(|_| ())?;
        return Ok(());
    }
    let no_body = head_request || status == hyper::StatusCode::NO_CONTENT;
    let attachment = headers
        .get("content-disposition")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.split(';').next())
        .is_some_and(|v| v.trim().eq_ignore_ascii_case("attachment"));
    let media_type = headers
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.split(';').next())
        .map(str::trim)
        .unwrap_or_default()
        .to_ascii_lowercase();
    let disarmed_svg = attachment && media_type == "image/svg+xml";
    let media_type = if disarmed_svg {
        "application/octet-stream".to_owned()
    } else {
        media_type
    };
    let allowed = matches!(
        media_type.as_str(),
        "image/png"
            | "image/jpeg"
            | "image/gif"
            | "image/webp"
            | "image/bmp"
            | "image/avif"
            | "audio/wav"
            | "audio/mpeg"
            | "audio/ogg"
            | "audio/mp4"
            | "audio/flac"
            | "audio/aac"
            | "video/webm"
            | "video/mp4"
            | "video/quicktime"
            | "application/octet-stream"
    );
    if (!allowed && status != hyper::StatusCode::NO_CONTENT)
        || headers
            .get("content-encoding")
            .is_some_and(|v| !v.as_bytes().eq_ignore_ascii_case(b"identity"))
    {
        output
            .send(MediaPart::Error(V3Response::error(
                502,
                "unsupported_media_type",
                "Child returned an unsupported media type.",
            )))
            .await
            .map_err(|_| ())?;
        return Ok(());
    }
    let mut head = format!(
        "HTTP/1.1 {} {}\r\n",
        status.as_u16(),
        status.canonical_reason().unwrap_or("")
    );
    if allowed {
        head.push_str(&format!("Content-Type: {media_type}\r\n"));
    }
    // The kind is decided here; the child only names the file.
    let kind = (attachment || media_type == "application/octet-stream").then_some("attachment");
    let name = headers
        .get("content-disposition")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.split_once(';'))
        .filter(|_| !disarmed_svg);
    let kind = kind.or_else(|| name.map(|_| "inline"));
    if let Some(kind) = kind {
        head.push_str("Content-Disposition: ");
        head.push_str(kind);
        if let Some((_, params)) = name {
            head.push(';');
            head.push_str(params);
        }
        head.push_str("\r\n");
    }
    head.push_str(
        "Content-Security-Policy: sandbox; default-src 'none'\r\nReferrer-Policy: no-referrer\r\n",
    );
    for name in [
        "accept-ranges",
        "content-range",
        "x-poracode-media-expires-at",
    ] {
        if let Some(value) = headers.get(name).and_then(|v| v.to_str().ok()) {
            head.push_str(&format!("{name}: {value}\r\n"));
        }
    }
    for (name, value) in cors_headers {
        head.push_str(&format!("{name}: {value}\r\n"));
    }
    head.push_str("Cache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\n");
    if no_body {
        if head_request
            && let Some(length) = headers.get("content-length").and_then(|v| v.to_str().ok())
            && !length.is_empty()
            && length.bytes().all(|b| b.is_ascii_digit())
        {
            head.push_str(&format!("Content-Length: {length}\r\n"));
        }
    } else {
        head.push_str("Transfer-Encoding: chunked\r\n");
    }
    head.push_str("Connection: close\r\n\r\n");
    output
        .send(MediaPart::Head(head.into_bytes()))
        .await
        .map_err(|_| ())?;
    if !no_body {
        let mut incoming = response.into_body();
        while let Some(frame) = incoming.frame().await {
            let frame = frame.map_err(|_| ())?;
            let Ok(data) = frame.into_data() else {
                continue;
            };
            let mut offset = 0;
            while offset < data.len() {
                let end = (offset + 64 * 1024).min(data.len());
                output
                    .send(MediaPart::Data(data.slice(offset..end)))
                    .await
                    .map_err(|_| ())?;
                offset = end;
            }
        }
    }
    output
        .send(MediaPart::End { chunked: !no_body })
        .await
        .map_err(|_| ())
}

/// Stream media with bounded backpressure. Errors are returned only before
/// the first response byte is written.
#[allow(clippy::too_many_arguments)]
pub(super) fn stream_media(
    socket: super::ChildSocket,
    method: &str,
    target: String,
    raw_headers: Vec<(String, String)>,
    body: Bytes,
    lifetime: &crate::forward_registry::ForwardLifetime,
    deadline_ms: u64,
    cors_headers: &[(String, String)],
    client: &mut crate::http::Connection,
) -> Result<(), V3Response> {
    let failure = || {
        V3Response::error(
            502,
            "environment_proxy_unreachable",
            "Failed to reach child environment endpoint.",
        )
    };
    let denied = || V3Response::error(403, "environment_media_invalid", "The environment changed.");
    let method = match method.to_ascii_uppercase().as_str() {
        "GET" => Method::GET,
        "HEAD" => Method::HEAD,
        _ => {
            return Err(V3Response::error(
                405,
                "method_not_allowed",
                "Unsupported media method.",
            ));
        }
    };
    let uri = Uri::try_from(target).map_err(|_| failure())?;
    let authority = uri.authority().ok_or_else(failure)?;
    if uri.scheme_str() != Some("http") || authority.as_str().contains('@') {
        return Err(failure());
    }
    let host = upstream_host_header(authority.host(), authority.port_u16().unwrap_or(80), false);
    let headers = request_headers(&raw_headers, &host, None).map_err(|_| failure())?;
    let target = uri
        .path_and_query()
        .map_or("/", |path| path.as_str())
        .to_owned();
    let _permit = ACTIVE.try_acquire().map_err(|_| {
        V3Response::error(
            503,
            "environment_proxy_busy",
            "Too many environment requests.",
        )
    })?;
    let runtime = RUNTIME
        .get_or_init(|| {
            tokio::runtime::Builder::new_multi_thread()
                .worker_threads(2)
                .thread_name("environment-http")
                .enable_all()
                .build()
                .map_err(|_| ())
        })
        .as_ref()
        .map_err(|_| failure())?;
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_err(|_| denied())?
        .as_millis()
        .min(u128::from(u64::MAX)) as u64;
    let remaining = deadline_ms
        .checked_sub(now)
        .filter(|n| *n > 0)
        .ok_or_else(denied)?;
    if lifetime.is_revoked() || socket.lifetime.is_revoked() {
        return Err(denied());
    }
    socket.stream.set_nonblocking(true).map_err(|_| failure())?;
    let client_socket = client.socket().try_clone_private().map_err(|_| failure())?;
    let _client_guard = lifetime
        .register_socket(&client_socket)
        .map_err(|_| denied())?;
    let shutdown = client_socket.try_clone_private().map_err(|_| failure())?;
    client.set_nonblocking(true).map_err(|_| failure())?;
    drop((raw_headers, uri));

    let cors_headers = cors_headers.to_vec();
    let lifetime_owned = lifetime.clone();
    let (tx, mut rx) = tokio::sync::mpsc::channel(4);
    let task = Driver(runtime.spawn(async move {
        let child_lifetime = socket.lifetime.clone();
        let deadline = tokio::time::Instant::now() + Duration::from_millis(remaining);
        let work = async {
            let result = media_exchange(
                socket.stream,
                method,
                target,
                headers,
                body,
                &cors_headers,
                &tx,
            )
            .await;
            if result.is_err() {
                let _ = tx.send(MediaPart::Error(failure())).await;
            }
            // Keep the child guard and cancellation watcher alive until the
            // client drains the bounded channel.
            let _ = &socket._guard;
            tx.closed().await;
        };
        tokio::select! {
            biased;
            _ = lifetime_owned.revoked() => {},
            _ = child_lifetime.revoked() => {},
            _ = tokio::time::sleep_until(deadline) => {},
            _ = work => {},
        }
        let _ = shutdown.shutdown(std::net::Shutdown::Both);
    }));
    let head = match rx.blocking_recv() {
        Some(MediaPart::Head(head)) if !lifetime.is_revoked() => head,
        result => {
            drop(task);
            let _ = client.set_nonblocking(false);
            return Err(match result {
                Some(MediaPart::Error(error)) => error,
                _ if lifetime.is_revoked() => denied(),
                _ => failure(),
            });
        }
    };
    if crate::forward_http::stream_write(client, &head).is_err() {
        let _ = client.shutdown(std::net::Shutdown::Both);
        return Ok(());
    }
    while let Some(part) = rx.blocking_recv() {
        let result = match part {
            MediaPart::Data(data) => {
                let prefix = format!("{:x}\r\n", data.len());
                crate::forward_http::stream_write(client, prefix.as_bytes())
                    .and_then(|()| crate::forward_http::stream_write(client, &data))
                    .and_then(|()| crate::forward_http::stream_write(client, b"\r\n"))
            }
            MediaPart::End { chunked } => {
                if chunked && crate::forward_http::stream_write(client, b"0\r\n\r\n").is_err() {
                    let _ = client.shutdown(std::net::Shutdown::Both);
                    return Ok(());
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
            _ => break,
        };
        if result.is_err() {
            break;
        }
    }
    let _ = client.shutdown(std::net::Shutdown::Both);
    Ok(())
}
#[cfg(test)]
#[allow(clippy::expect_used)]
mod tests {
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::thread;

    use super::*;

    #[test]
    fn media_stream_keeps_the_download_name() -> Result<(), String> {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("runtime");
        let (base, socket, upstream) = fixture(b"HTTP/1.1 200 OK\r\nContent-Type: application/octet-stream\r\nContent-Disposition: attachment; filename=\"a.zip\"; filename*=UTF-8''a.zip\r\nContent-Length: 1\r\nConnection: close\r\n\r\nx");
        socket.set_nonblocking(true).expect("nonblocking");
        let (tx, mut rx) = tokio::sync::mpsc::channel(4);
        runtime
            .block_on(media_exchange(
                socket,
                Method::GET,
                format!("{base}/api/files/media"),
                HeaderMap::new(),
                Bytes::new(),
                &[],
                &tx,
            ))
            .expect("exchange");
        let Ok(MediaPart::Head(head)) = rx.try_recv() else {
            return Err("missing response head".to_owned());
        };
        let head = String::from_utf8(head).expect("response head");
        assert!(head.contains(
            "Content-Disposition: attachment; filename=\"a.zip\"; filename*=UTF-8''a.zip\r\n"
        ));
        assert!(head.contains("Content-Security-Policy: sandbox; default-src 'none'\r\n"));
        assert!(head.contains("Referrer-Policy: no-referrer\r\n"));
        upstream.join().expect("upstream");
        Ok(())
    }

    #[test]
    fn media_stream_rejects_active_content_and_preserves_safe_attachments() -> Result<(), String> {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("runtime");
        for (response, expected_type) in [
            (b"HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: 1\r\nConnection: close\r\n\r\nx".as_slice(), None),
            (b"HTTP/1.1 200 OK\r\nContent-Type: image/svg+xml\r\nContent-Length: 1\r\nConnection: close\r\n\r\nx".as_slice(), None),
            (b"HTTP/1.1 200 OK\r\nContent-Type: image/svg+xml\r\nContent-Disposition: attachment; filename=unsafe.svg\r\nContent-Length: 1\r\nConnection: close\r\n\r\nx".as_slice(), Some("application/octet-stream")),
            (b"HTTP/1.1 204 No Content\r\nConnection: close\r\n\r\n".as_slice(), Some("")),
        ] {
            let (base, socket, upstream) = fixture(response);
            socket.set_nonblocking(true).expect("nonblocking");
            let (tx, mut rx) = tokio::sync::mpsc::channel(4);
            runtime.block_on(media_exchange(
                socket, Method::GET, format!("{base}/api/files/media"),
                HeaderMap::new(), Bytes::new(), &[], &tx,
            )).expect("exchange");
            match (rx.try_recv().expect("response"), expected_type) {
                (MediaPart::Head(head), Some(expected)) => {
                    let head = String::from_utf8(head).expect("response head").to_ascii_lowercase();
                    assert!(!head.contains("image/svg+xml"));
                    if !expected.is_empty() {
                        assert!(head.contains(&format!("content-type: {expected}\r\n")));
                        assert!(head.contains("content-disposition: attachment\r\n"));
                        assert!(!head.contains("unsafe.svg"));
                    } else {
                        assert!(!head.contains("transfer-encoding:"));
                    }
                }
                (MediaPart::Error(error), None) => assert_eq!(error.status, 502),
                _ => return Err("unexpected media response".into()),
            }
            if expected_type == Some("") {
                assert!(matches!(rx.try_recv(), Ok(MediaPart::End { chunked: false })));
            }
            upstream.join().expect("upstream");
        }
        Ok(())
    }

    #[test]
    fn media_stream_is_bounded_and_delivers_before_upstream_finishes() {
        use std::io::BufRead;
        use std::sync::mpsc;
        use std::time::{SystemTime, UNIX_EPOCH};

        const SIZE: usize = 33 * 1024 * 1024;
        let target = TcpListener::bind("127.0.0.1:0").expect("target");
        let target_addr = target.local_addr().expect("target address");
        let child = TcpStream::connect(target_addr).expect("child socket");
        let child_lifetime = crate::forward_registry::ForwardLifetime::for_test(target_addr.port());
        let child_guard = child_lifetime.register_socket(&child).expect("child guard");
        let (release_tx, release_rx) = mpsc::channel();
        let (done_tx, done_rx) = mpsc::channel();
        let upstream = thread::spawn(move || {
            let (mut socket, _) = target.accept().expect("child connection");
            socket
                .set_read_timeout(Some(Duration::from_secs(10)))
                .expect("timeout");
            let mut request = Vec::new();
            while !request.ends_with(b"\r\n\r\n") {
                assert!(request.len() < 16 * 1024);
                let mut byte = [0];
                socket.read_exact(&mut byte).expect("child request");
                request.push(byte[0]);
            }
            let request = String::from_utf8(request)
                .expect("child request headers")
                .to_ascii_lowercase();
            assert!(request.starts_with("get /api/files/media?ticket=child http/1.1\r\n"));
            assert!(request.contains("range: bytes=0-\r\n"));
            for header in [
                "authorization:",
                "cookie:",
                "origin:",
                "referer:",
                "x-poracode-relay-request:",
                "x-poracode-environment-authorization:",
                "x-private:",
            ] {
                assert!(!request.contains(header));
            }
            write!(socket, "HTTP/1.1 200 OK\r\nContent-Type: image/png\r\nContent-Length: {}\r\nSet-Cookie: secret=1\r\nAccess-Control-Allow-Origin: *\r\nX-Untrusted: value\r\nConnection: close\r\n\r\nx", SIZE + 1)
                .expect("first byte");
            release_rx
                .recv_timeout(Duration::from_secs(10))
                .expect("first byte delivered");
            let block = [b'x'; 64 * 1024];
            for _ in 0..SIZE / block.len() {
                socket.write_all(&block).expect("media block");
            }
            done_tx.send(()).expect("producer completion");
        });
        let listener = TcpListener::bind("127.0.0.1:0").expect("client listener");
        let mut client =
            TcpStream::connect(listener.local_addr().expect("client address")).expect("client");
        client
            .set_read_timeout(Some(Duration::from_secs(30)))
            .expect("client timeout");
        let (server, _) = listener.accept().expect("server connection");
        let worker = thread::spawn(move || {
            let mut client = crate::http::Connection::from(server);
            let lifetime = crate::forward_registry::ForwardLifetime::for_test(target_addr.port());
            let deadline = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .expect("clock")
                .as_millis() as u64
                + 60_000;
            stream_media(
                super::super::ChildSocket {
                    stream: child,
                    _guard: child_guard,
                    lifetime: child_lifetime,
                },
                "GET",
                format!("http://{target_addr}/api/files/media?ticket=child"),
                vec![
                    ("Authorization".into(), "Bearer parent-fixture".into()),
                    ("Cookie".into(), "parent=fixture".into()),
                    ("Origin".into(), "https://desktop.example".into()),
                    ("Referer".into(), "https://desktop.example/private".into()),
                    ("X-Poracode-Relay-Request".into(), "fixture".into()),
                    (
                        "X-Poracode-Environment-Authorization".into(),
                        "fixture".into(),
                    ),
                    ("Connection".into(), "x-private".into()),
                    ("X-Private".into(), "fixture".into()),
                    ("Range".into(), "bytes=0-".into()),
                ],
                Bytes::new(),
                &lifetime,
                deadline,
                &[(
                    "Access-Control-Allow-Origin".into(),
                    "https://desktop.example".into(),
                )],
                &mut client,
            )
            .is_ok()
        });
        let mut reader = std::io::BufReader::new(&mut client);
        let mut head = String::new();
        loop {
            let mut line = String::new();
            assert!(reader.read_line(&mut line).expect("response head") > 0);
            head.push_str(&line);
            if line == "\r\n" {
                break;
            }
        }
        let lower = head.to_ascii_lowercase();
        assert!(lower.starts_with("http/1.1 200"));
        assert!(lower.contains("content-type: image/png\r\n"));
        assert!(lower.contains("access-control-allow-origin: https://desktop.example\r\n"));
        assert!(!lower.contains("set-cookie:") && !lower.contains("x-untrusted:"));
        let mut total = 0;
        let mut first = true;
        let mut buffer = [0u8; 64 * 1024];
        loop {
            let mut line = String::new();
            assert!(reader.read_line(&mut line).expect("chunk size") > 0);
            let size = usize::from_str_radix(line.trim(), 16).expect("chunk length");
            if size == 0 {
                break;
            }
            assert!(size <= buffer.len());
            reader.read_exact(&mut buffer[..size]).expect("chunk data");
            let mut end = [0; 2];
            reader.read_exact(&mut end).expect("chunk terminator");
            assert_eq!(&end, b"\r\n");
            total += size;
            if first {
                first = false;
                release_tx.send(()).expect("release producer");
                assert!(matches!(
                    done_rx.recv_timeout(Duration::from_millis(100)),
                    Err(mpsc::RecvTimeoutError::Timeout)
                ));
            }
        }
        assert_eq!(total, SIZE + 1);
        done_rx
            .recv_timeout(Duration::from_secs(5))
            .expect("producer finished");
        upstream.join().expect("upstream");
        assert!(worker.join().expect("stream worker"));
    }

    /// A child that answers in `parts`, pausing before each one.
    fn slow_child(parts: Vec<(u64, Vec<u8>)>) -> (String, TcpStream, thread::JoinHandle<()>) {
        let listener = TcpListener::bind("127.0.0.1:0").expect("listener");
        let address = listener.local_addr().expect("address");
        let socket = TcpStream::connect(address).expect("connect");
        let worker = thread::spawn(move || {
            let (mut peer, _) = listener.accept().expect("accept");
            peer.set_read_timeout(Some(Duration::from_secs(5)))
                .expect("timeout");
            let mut request = Vec::new();
            let mut byte = [0];
            while !request.ends_with(b"\r\n\r\n") {
                peer.read_exact(&mut byte).expect("request head");
                request.push(byte[0]);
            }
            for (pause, part) in parts {
                thread::sleep(Duration::from_millis(pause));
                if peer.write_all(&part).is_err() {
                    break;
                }
            }
        });
        (format!("http://{address}"), socket, worker)
    }

    #[test]
    fn a_slow_body_is_bounded_by_progress_not_by_its_total_time() {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("runtime");
        let deadlines = Deadlines {
            head: Duration::from_secs(5),
            idle: Duration::from_secs(2),
            body: Duration::from_secs(20),
        };
        let run = |parts: Vec<(u64, Vec<u8>)>, deadlines: Deadlines| {
            let (base, socket, worker) = slow_child(parts);
            socket.set_nonblocking(true).expect("nonblocking");
            let response = runtime.block_on(perform(
                socket,
                Method::GET,
                format!("{base}/api/test"),
                HeaderMap::new(),
                Bytes::new(),
                MAX_PROXY_RESPONSE_BYTES,
                deadlines,
            ));
            worker.join().expect("child");
            response
        };
        let head = b"HTTP/1.1 200 OK\r\nContent-Length: 4\r\nConnection: close\r\n\r\n".to_vec();
        // Four pauses add up to more than one idle window.
        let parts = vec![
            (0, head.clone()),
            (600, b"a".to_vec()),
            (600, b"b".to_vec()),
            (600, b"c".to_vec()),
            (600, b"d".to_vec()),
        ];
        let response = run(parts, deadlines);
        assert_eq!(
            (response.status, response.body.as_slice()),
            (200, &b"abcd"[..])
        );

        // A child that goes silent is still refused.
        let stalled = run(
            vec![
                (0, head.clone()),
                (0, b"a".to_vec()),
                (700, b"bcd".to_vec()),
            ],
            Deadlines {
                idle: Duration::from_millis(100),
                ..deadlines
            },
        );
        assert_eq!(stalled.status, 502);
        // And a body that keeps trickling still ends.
        let endless = run(
            vec![
                (0, head),
                (150, b"a".to_vec()),
                (150, b"b".to_vec()),
                (150, b"c".to_vec()),
                (150, b"d".to_vec()),
            ],
            Deadlines {
                body: Duration::from_millis(300),
                ..deadlines
            },
        );
        assert_eq!(endless.status, 502);
    }

    #[test]
    fn deadlines_cover_client_waits_and_stay_finite() {
        let read = Deadlines::for_method(&Method::GET);
        let write = Deadlines::for_method(&Method::POST);
        assert!(read.head > Duration::from_secs(5 * 60));
        assert!(write.head > Duration::from_secs(40 * 60));
        assert!(write.head < Duration::from_secs(60 * 60));
        assert!(read.body < Duration::from_secs(60 * 60));
    }

    #[test]
    fn a_response_larger_than_the_ordinary_size_passes_up_to_the_cap() {
        for (size, status) in [
            (ORDINARY_PROXY_RESPONSE_BYTES + 1024, 200),
            (MAX_PROXY_RESPONSE_BYTES + 1, 502),
        ] {
            let head =
                format!("HTTP/1.1 200 OK\r\nContent-Length: {size}\r\nConnection: close\r\n\r\n");
            let (base, socket, worker) =
                slow_child(vec![(0, head.into_bytes()), (0, vec![b'x'; size])]);
            let response = exchange(
                socket,
                "GET",
                &format!("{base}/api/test"),
                &[],
                Bytes::new(),
                None,
            );
            worker.join().expect("child");
            assert_eq!(response.status, status);
            if status == 200 {
                assert_eq!(response.body.len(), size);
            }
        }
    }

    #[test]
    fn one_child_cannot_take_every_slot() {
        let held: Vec<_> = (0..MAX_EXCHANGES_PER_CHILD)
            .map(|_| ChildSlot::acquire("slot-test:1").expect("slot"))
            .collect();
        assert!(ChildSlot::acquire("slot-test:1").is_none());
        assert!(ChildSlot::acquire("slot-test:2").is_some());
        drop(held);
        assert!(ChildSlot::acquire("slot-test:1").is_some());
    }

    fn fixture(response: &'static [u8]) -> (String, TcpStream, thread::JoinHandle<String>) {
        let listener = TcpListener::bind("127.0.0.1:0").expect("listener");
        let address = listener.local_addr().expect("address");
        let socket = TcpStream::connect(address).expect("connect");
        let worker = thread::spawn(move || {
            let (mut peer, _) = listener.accept().expect("accept");
            peer.set_read_timeout(Some(Duration::from_secs(5)))
                .expect("timeout");
            let mut request = Vec::new();
            let mut byte = [0];
            while !request.ends_with(b"\r\n\r\n") {
                peer.read_exact(&mut byte).expect("request head");
                request.push(byte[0]);
            }
            peer.write_all(response).expect("response");
            String::from_utf8(request).expect("request UTF-8")
        });
        (format!("http://{address}"), socket, worker)
    }

    #[test]
    fn an_unchanged_child_answer_passes_through() {
        let (base, socket, worker) =
            fixture(b"HTTP/1.1 304 Not Modified\r\nETag: \"a\"\r\nConnection: close\r\n\r\n");
        let response = exchange(
            socket,
            "GET",
            &format!("{base}/api/test"),
            &[("If-None-Match".into(), "\"a\"".into())],
            Bytes::new(),
            None,
        );
        let request = worker.join().expect("worker").to_ascii_lowercase();
        assert!(request.contains("if-none-match: \"a\"\r\n"));
        assert_eq!(response.status, 304);
    }

    #[test]
    fn strips_parent_credentials_and_preserves_child_protocol_and_media_expiry() {
        let (base, socket, worker) = fixture(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nContent-Type: text/plain\r\nx-poracode-media-expires-at: 123\r\nSet-Cookie: hidden=1\r\nAccess-Control-Allow-Origin: *\r\nConnection: close\r\n\r\nok");
        let headers = vec![
            ("Authorization".into(), "Bearer parent".into()),
            ("Cookie".into(), "parent=secret".into()),
            (
                "X-Poracode-Environment-Authorization".into(),
                "parent-secret".into(),
            ),
            ("X-Poracode-Protocol-Version".into(), "3".into()),
            ("X-Poracode-Command-Id".into(), "command-1".into()),
            ("X-Poracode-Project-Command-Result".into(), "bounded".into()),
            ("X-Poracode-Relay-Request".into(), "relay-secret".into()),
            ("Connection".into(), "x-private".into()),
            ("X-Private".into(), "secret".into()),
        ];
        let response = exchange(
            socket,
            "GET",
            &format!("{base}/api/test?q=1"),
            &headers,
            Bytes::new(),
            Some("Bearer child"),
        );
        let request = worker.join().expect("worker").to_ascii_lowercase();
        assert!(request.starts_with("get /api/test?q=1 http/1.1\r\n"));
        assert!(request.contains("authorization: bearer child\r\n"));
        assert!(request.contains("x-poracode-protocol-version: 3\r\n"));
        assert!(request.contains("x-poracode-command-id: command-1\r\n"));
        assert!(request.contains("x-poracode-project-command-result: bounded\r\n"));
        for secret in [
            "relay-secret",
            "bearer parent",
            "parent=secret",
            "parent-secret",
            "x-private:",
        ] {
            assert!(!request.contains(secret));
        }
        assert_eq!(response.body, b"ok");
        assert!(
            response
                .headers
                .iter()
                .any(|(name, value)| name == "x-poracode-media-expires-at" && value == "123")
        );
        assert!(
            !response
                .headers
                .iter()
                .any(|(name, _)| name == "set-cookie" || name.starts_with("access-control-"))
        );
    }

    #[test]
    fn refuses_redirect_and_limits_media_range_probe() {
        let (base, socket, worker) = fixture(
            b"HTTP/1.1 302 Found\r\nLocation: http://example.invalid/\r\nContent-Length: 0\r\n\r\n",
        );
        let response = exchange(
            socket,
            "GET",
            &format!("{base}/api/test"),
            &[],
            Bytes::new(),
            None,
        );
        worker.join().expect("worker");
        assert_eq!(response.status, 502);
        assert!(
            String::from_utf8_lossy(&response.body).contains("environment_proxy_redirect_refused")
        );

        for (body, status) in [(b"x".as_slice(), 206), (b"xy".as_slice(), 502)] {
            let response_bytes: &'static [u8] = if body.len() == 1 {
                b"HTTP/1.1 206 Partial Content\r\nContent-Length: 1\r\n\r\nx"
            } else {
                b"HTTP/1.1 206 Partial Content\r\nContent-Length: 2\r\n\r\nxy"
            };
            let (base, socket, worker) = fixture(response_bytes);
            let headers = vec![("Range".into(), "bytes=0-0".into())];
            let response = exchange(
                socket,
                "GET",
                &format!("{base}/api/files/media"),
                &headers,
                Bytes::new(),
                None,
            );
            worker.join().expect("worker");
            assert_eq!(response.status, status);
        }
    }
}
