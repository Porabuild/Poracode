//! Bounded native HTTP transport for the agents-usage `HttpClient` port.
//!
//! Request and reply JSONL stay private to the host process. Diagnostics are
//! stable generic codes and never contain URLs, headers, bodies, or credentials.

use std::collections::BTreeMap;
use std::io::{self, Read, Write};
use std::time::{Duration, Instant};

use base64::Engine as _;
use serde::{Deserialize, Serialize};
use ureq::http::{HeaderName, HeaderValue};
use ureq::{Agent, Proxy};
use url::Url;

const MAX_REQUEST_FRAME_BYTES: usize = 3 * 1024 * 1024;
const MAX_REQUEST_BODY_BYTES: usize = 2 * 1024 * 1024;
const MAX_RESPONSE_BODY_BYTES: usize = 32 * 1024 * 1024;
const MAX_RESPONSE_FRAME_BYTES: usize = 44 * 1024 * 1024;
const MAX_HEADER_COUNT: usize = 128;
const MAX_HEADER_BYTES: usize = 64 * 1024;
const MAX_URL_BYTES: usize = 16 * 1024;
const MAX_TIMEOUT_MS: u64 = 120_000;
const DEFAULT_TIMEOUT_MS: u64 = 15_000;
const MAX_REDIRECTS: usize = 20;
const NETWORK_RETRY_DELAY: Duration = Duration::from_secs(1);

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Request {
    url: String,
    #[serde(default = "default_method")]
    method: String,
    #[serde(default)]
    headers: BTreeMap<String, String>,
    #[serde(default)]
    body: Option<String>,
    #[serde(default)]
    body_base64: Option<String>,
    #[serde(default)]
    timeout_ms: Option<u64>,
    #[serde(default)]
    max_response_bytes: Option<usize>,
    #[serde(default)]
    redirect: RedirectPolicy,
}

fn default_method() -> String {
    "GET".to_owned()
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq)]
#[serde(rename_all = "lowercase")]
enum RedirectPolicy {
    #[default]
    Follow,
    Error,
    Manual,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct Reply {
    #[serde(skip_serializing_if = "Option::is_none")]
    status: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    headers: Option<BTreeMap<String, String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    body_base64: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    set_cookies: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<&'static str>,
}

impl Reply {
    fn error(code: &'static str) -> Self {
        Self {
            status: None,
            headers: None,
            body_base64: None,
            set_cookies: None,
            error: Some(code),
        }
    }
}

#[derive(Debug)]
struct ResponseData {
    status: u16,
    headers: BTreeMap<String, String>,
    body: Vec<u8>,
    set_cookies: Vec<String>,
}

/// Serve one bounded request and return its response on stdout.
pub fn serve() -> Result<(), String> {
    let mut input = Vec::with_capacity(4096);
    io::stdin()
        .take((MAX_REQUEST_FRAME_BYTES + 1) as u64)
        .read_to_end(&mut input)
        .map_err(|_| "unable to read usage HTTP request".to_owned())?;

    let reply = if input.len() > MAX_REQUEST_FRAME_BYTES {
        Reply::error("request-too-large")
    } else {
        match serde_json::from_slice::<Request>(&input) {
            Ok(request) => match perform(request) {
                Ok(response) => Reply {
                    status: Some(response.status),
                    headers: Some(response.headers),
                    body_base64: Some(
                        base64::engine::general_purpose::STANDARD.encode(response.body),
                    ),
                    set_cookies: (!response.set_cookies.is_empty()).then_some(response.set_cookies),
                    error: None,
                },
                Err(code) => Reply::error(code),
            },
            Err(_) => Reply::error("invalid-request"),
        }
    };
    let mut output = serde_json::to_vec(&reply)
        .map_err(|_| "unable to encode usage HTTP response".to_owned())?;
    if output.len() > MAX_RESPONSE_FRAME_BYTES {
        output = serde_json::to_vec(&Reply::error("response-too-large"))
            .map_err(|_| "unable to encode usage HTTP response".to_owned())?;
    }
    output.push(b'\n');
    let stdout = io::stdout();
    let mut stdout = stdout.lock();
    stdout
        .write_all(&output)
        .and_then(|()| stdout.flush())
        .map_err(|_| "unable to write usage HTTP response".to_owned())
}

fn perform(request: Request) -> Result<ResponseData, &'static str> {
    let timeout_ms = request.timeout_ms.unwrap_or(DEFAULT_TIMEOUT_MS);
    if !(1..=MAX_TIMEOUT_MS).contains(&timeout_ms) {
        return Err("invalid-timeout");
    }
    let deadline = Instant::now() + Duration::from_millis(timeout_ms);
    let max_response_bytes = request
        .max_response_bytes
        .unwrap_or(MAX_RESPONSE_BODY_BYTES);
    if max_response_bytes == 0 || max_response_bytes > MAX_RESPONSE_BODY_BYTES {
        return Err("invalid-response-limit");
    }
    let mut url = parse_target_url(&request.url)?;
    let mut method = request.method;
    if !matches!(method.as_str(), "GET" | "POST") {
        return Err("unsupported-method");
    }
    if request.body.is_some() && request.body_base64.is_some() {
        return Err("invalid-request");
    }
    let mut body = match (request.body, request.body_base64) {
        (Some(text), None) => Some(text.into_bytes()),
        (None, Some(encoded)) => Some(
            base64::engine::general_purpose::STANDARD
                .decode(encoded)
                .map_err(|_| "invalid-request")?,
        ),
        (None, None) => None,
        (Some(_), Some(_)) => return Err("invalid-request"),
    };
    if body
        .as_ref()
        .is_some_and(|body| body.len() > MAX_REQUEST_BODY_BYTES)
    {
        return Err("request-too-large");
    }
    if method == "GET" && body.is_some() {
        return Err("invalid-request");
    }
    let mut headers = request.headers;
    validate_headers(&headers)?;
    let proxy = opted_in_proxy(&url)?;
    let mut redirect_count = 0;
    let mut retried_get = false;

    loop {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return Err("request-timeout");
        }
        match send_once(
            &url,
            &method,
            &headers,
            body.as_deref(),
            proxy.as_ref(),
            remaining,
            max_response_bytes,
        ) {
            Ok(response) => {
                let location = response.headers.get("location").cloned();
                let is_redirect =
                    matches!(response.status, 301 | 302 | 303 | 307 | 308) && location.is_some();
                if !is_redirect || request.redirect == RedirectPolicy::Manual {
                    return Ok(response);
                }
                if request.redirect == RedirectPolicy::Error {
                    return Err("redirect-disallowed");
                }
                if redirect_count >= MAX_REDIRECTS {
                    return Err("too-many-redirects");
                }
                let next = url
                    .join(location.as_deref().unwrap_or_default())
                    .map_err(|_| "invalid-redirect")?;
                validate_target_url(&next)?;
                if !same_origin(&url, &next) {
                    // Refuse cross-origin hops rather than forwarding any caller
                    // headers or request body to a different service.
                    return Err("cross-origin-redirect-disallowed");
                }
                if (response.status == 303 && method != "GET")
                    || (matches!(response.status, 301 | 302) && method == "POST")
                {
                    method = "GET".to_owned();
                    body = None;
                    headers.retain(|name, _| {
                        !matches!(
                            name.to_ascii_lowercase().as_str(),
                            "content-type"
                                | "content-encoding"
                                | "content-language"
                                | "content-location"
                        )
                    });
                }
                url = next;
                redirect_count += 1;
            }
            Err(error) if method == "GET" && !retried_get && error.retryable => {
                let remaining = deadline.saturating_duration_since(Instant::now());
                if remaining <= NETWORK_RETRY_DELAY {
                    return Err("request-timeout");
                }
                std::thread::sleep(NETWORK_RETRY_DELAY);
                if Instant::now() >= deadline {
                    return Err("request-timeout");
                }
                retried_get = true;
            }
            Err(error) => return Err(error.code),
        }
    }
}

fn parse_target_url(raw: &str) -> Result<Url, &'static str> {
    if raw.len() > MAX_URL_BYTES {
        return Err("invalid-url");
    }
    let url = Url::parse(raw).map_err(|_| "invalid-url")?;
    validate_target_url(&url)?;
    Ok(url)
}

fn validate_target_url(url: &Url) -> Result<(), &'static str> {
    let allowed_scheme =
        url.scheme() == "https" || (url.scheme() == "http" && is_loopback_url(url));
    if !allowed_scheme
        || url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.fragment().is_some()
    {
        return Err("invalid-url");
    }
    Ok(())
}

fn is_loopback_url(url: &Url) -> bool {
    match url.host() {
        Some(url::Host::Domain(host)) => host.eq_ignore_ascii_case("localhost"),
        Some(url::Host::Ipv4(address)) => address.is_loopback(),
        Some(url::Host::Ipv6(address)) => address.is_loopback(),
        None => false,
    }
}

fn same_origin(left: &Url, right: &Url) -> bool {
    left.scheme().eq_ignore_ascii_case(right.scheme())
        && left
            .host_str()
            .zip(right.host_str())
            .is_some_and(|(a, b)| a.eq_ignore_ascii_case(b))
        && left.port_or_known_default() == right.port_or_known_default()
}

fn validate_headers(headers: &BTreeMap<String, String>) -> Result<(), &'static str> {
    if headers.len() > MAX_HEADER_COUNT {
        return Err("too-many-headers");
    }
    let size = headers
        .iter()
        .try_fold(0usize, |sum, (name, value)| {
            sum.checked_add(name.len())?.checked_add(value.len())
        })
        .ok_or("headers-too-large")?;
    if size > MAX_HEADER_BYTES {
        return Err("headers-too-large");
    }
    for (name, value) in headers {
        let parsed_name = HeaderName::from_bytes(name.as_bytes()).map_err(|_| "invalid-header")?;
        HeaderValue::from_str(value).map_err(|_| "invalid-header")?;
        if matches!(
            parsed_name.as_str(),
            "host" | "connection" | "content-length" | "transfer-encoding" | "proxy-authorization"
        ) {
            return Err("invalid-header");
        }
    }
    Ok(())
}

fn opted_in_proxy(url: &Url) -> Result<Option<Proxy>, &'static str> {
    if is_loopback_url(url) || !node_env_proxy_enabled() {
        return Ok(None);
    }
    let proxy = std::env::var("HTTPS_PROXY")
        .ok()
        .filter(|value| !value.is_empty())
        .or_else(|| {
            std::env::var("https_proxy")
                .ok()
                .filter(|value| !value.is_empty())
        });
    let bypass = std::env::var("NO_PROXY")
        .ok()
        .filter(|value| !value.is_empty())
        .or_else(|| {
            std::env::var("no_proxy")
                .ok()
                .filter(|value| !value.is_empty())
        });
    poracode_forge_http::proxy_for(url, proxy.as_deref(), bypass.as_deref())
        .map_err(|_| "invalid-proxy")
}

fn node_env_proxy_enabled() -> bool {
    std::env::var("NODE_USE_ENV_PROXY").is_ok_and(|value| value == "1")
        || std::env::var("NODE_OPTIONS").is_ok_and(|options| {
            options
                .split_ascii_whitespace()
                .any(|option| option == "--use-env-proxy")
        })
}

fn send_once(
    url: &Url,
    method: &str,
    headers: &BTreeMap<String, String>,
    body: Option<&[u8]>,
    proxy: Option<&Proxy>,
    timeout: Duration,
    max_response_bytes: usize,
) -> Result<ResponseData, SendError> {
    let tls =
        poracode_forge_http::tls_config().map_err(|_| SendError::permanent("tls-unavailable"))?;
    let agent: Agent = Agent::config_builder()
        .proxy(proxy.cloned())
        .http_status_as_error(false)
        .max_redirects(0)
        .max_idle_connections(0)
        .user_agent("")
        .accept("")
        .tls_config(tls)
        .timeout_global(Some(timeout))
        .build()
        .into();
    let mut builder = ureq::http::Request::builder()
        .method(method)
        .uri(url.as_str());
    for (name, value) in headers {
        builder = builder.header(name.as_str(), value.as_str());
    }
    let request_body = body.map_or_else(Vec::new, <[u8]>::to_vec);
    let request = builder
        .body(request_body)
        .map_err(|_| SendError::permanent("invalid-request"))?;
    let response = agent.run(request).map_err(classify_network_error)?;
    let status = response.status().as_u16();
    let mut response_headers = BTreeMap::new();
    let mut set_cookies = Vec::new();
    let mut header_bytes = 0usize;
    for (name, value) in response.headers().iter() {
        let value = value
            .to_str()
            .map_err(|_| SendError::permanent("invalid-response"))?;
        header_bytes = header_bytes
            .saturating_add(name.as_str().len())
            .saturating_add(value.len());
        if header_bytes > MAX_HEADER_BYTES {
            return Err(SendError::permanent("response-too-large"));
        }
        let key = name.as_str().to_ascii_lowercase();
        if key == "set-cookie" {
            set_cookies.push(value.to_owned());
        }
        response_headers
            .entry(key)
            .and_modify(|existing: &mut String| {
                existing.push_str(", ");
                existing.push_str(value);
            })
            .or_insert_with(|| value.to_owned());
    }
    let mut response_body = Vec::new();
    response
        .into_body()
        .as_reader()
        .take((max_response_bytes + 1) as u64)
        .read_to_end(&mut response_body)
        .map_err(|error| {
            if matches!(
                error.kind(),
                io::ErrorKind::TimedOut | io::ErrorKind::WouldBlock
            ) || error
                .get_ref()
                .and_then(|source| source.downcast_ref::<ureq::Error>())
                .is_some_and(|source| matches!(source, ureq::Error::Timeout(_)))
            {
                SendError::permanent("request-timeout")
            } else {
                SendError::permanent("request-failed")
            }
        })?;
    if response_body.len() > max_response_bytes {
        return Err(SendError::permanent("response-too-large"));
    }
    Ok(ResponseData {
        status,
        headers: response_headers,
        body: response_body,
        set_cookies,
    })
}

#[derive(Clone, Copy, Debug)]
struct SendError {
    code: &'static str,
    retryable: bool,
}

impl SendError {
    const fn permanent(code: &'static str) -> Self {
        Self {
            code,
            retryable: false,
        }
    }
}

fn classify_network_error(error: ureq::Error) -> SendError {
    use std::io::ErrorKind;
    match error {
        ureq::Error::Timeout(_) => SendError {
            code: "request-timeout",
            retryable: true,
        },
        ureq::Error::HostNotFound | ureq::Error::ConnectionFailed => SendError {
            code: "request-failed",
            retryable: true,
        },
        ureq::Error::Io(ref io_error)
            if matches!(
                io_error.kind(),
                ErrorKind::ConnectionRefused
                    | ErrorKind::ConnectionReset
                    | ErrorKind::ConnectionAborted
                    | ErrorKind::NotConnected
                    | ErrorKind::AddrNotAvailable
                    | ErrorKind::TimedOut
                    | ErrorKind::WouldBlock
                    | ErrorKind::NetworkUnreachable
                    | ErrorKind::HostUnreachable
            ) =>
        {
            SendError {
                code: "request-failed",
                retryable: true,
            }
        }
        ureq::Error::Tls(_) | ureq::Error::Rustls(_) | ureq::Error::Pem(_) => {
            SendError::permanent("tls-failed")
        }
        _ => SendError::permanent("request-failed"),
    }
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::net::{TcpListener, TcpStream};

    fn local_request(
        url: String,
        method: &str,
        timeout_ms: u64,
        max_response_bytes: usize,
    ) -> Request {
        Request {
            url,
            method: method.to_owned(),
            headers: BTreeMap::new(),
            body: None,
            body_base64: None,
            timeout_ms: Some(timeout_ms),
            max_response_bytes: Some(max_response_bytes),
            redirect: RedirectPolicy::Follow,
        }
    }

    fn read_headers(stream: &mut TcpStream) -> io::Result<()> {
        stream.set_read_timeout(Some(Duration::from_secs(2)))?;
        let mut bytes = Vec::with_capacity(1024);
        let mut chunk = [0_u8; 1024];
        while bytes.len() < 16 * 1024 {
            let read = stream.read(&mut chunk)?;
            if read == 0 {
                break;
            }
            bytes.extend_from_slice(&chunk[..read]);
            if bytes.windows(4).any(|window| window == b"\r\n\r\n") {
                return Ok(());
            }
        }
        Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "missing request headers",
        ))
    }

    fn respond(stream: &mut TcpStream, status: u16, body: &[u8]) -> io::Result<()> {
        write!(
            stream,
            "HTTP/1.1 {status} Test\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
            body.len()
        )?;
        stream.write_all(body)?;
        stream.flush()
    }

    #[test]
    fn accepts_https_and_only_loopback_http() {
        assert!(parse_target_url("https://usage.example/quota").is_ok());
        assert!(parse_target_url("http://127.0.0.1:8123/quota").is_ok());
        assert!(parse_target_url("http://[::1]:8123/quota").is_ok());
        assert!(parse_target_url("http://localhost:8123/quota").is_ok());
        assert!(parse_target_url("http://usage.example/quota").is_err());
    }

    #[test]
    fn rejects_credentials_fragments_and_non_loopback_http() {
        for url in [
            "https://user:secret@usage.example/quota",
            "https://usage.example/quota#token",
            "http://example.com/quota",
            "file:///tmp/data",
        ] {
            assert!(parse_target_url(url).is_err(), "{url}");
        }
    }

    #[test]
    fn only_same_origin_redirects_are_followable() -> Result<(), Box<dyn std::error::Error>> {
        let original = Url::parse("https://usage.example/a")?;
        assert!(same_origin(
            &original,
            &Url::parse("https://usage.example/b")?
        ));
        assert!(!same_origin(
            &original,
            &Url::parse("https://other.example/b")?
        ));
        assert!(!same_origin(
            &original,
            &Url::parse("http://usage.example/b")?
        ));
        Ok(())
    }

    #[test]
    fn request_bytes_decode_and_redirect_default_is_follow()
    -> Result<(), Box<dyn std::error::Error>> {
        let body = base64::engine::general_purpose::STANDARD.encode([0, 0xff, 1]);
        let decoded = base64::engine::general_purpose::STANDARD.decode(body)?;
        assert_eq!(decoded, [0, 0xff, 1]);
        let request: Request = serde_json::from_value(json!({"url":"https://usage.example"}))?;
        assert_eq!(request.redirect, RedirectPolicy::Follow);
        Ok(())
    }

    #[test]
    fn errors_never_serialize_request_fields() -> Result<(), Box<dyn std::error::Error>> {
        let reply = serde_json::to_string(&Reply::error("request-failed"))?;
        assert_eq!(reply, r#"{"error":"request-failed"}"#);
        assert!(!reply.contains("usage.example"));
        Ok(())
    }

    #[test]
    fn validates_headers_and_rejects_hop_by_hop_values() {
        let mut headers = BTreeMap::new();
        headers.insert("Authorization".to_owned(), "Bearer fixture".to_owned());
        assert!(validate_headers(&headers).is_ok());
        headers.insert("Host".to_owned(), "attacker.example".to_owned());
        assert!(validate_headers(&headers).is_err());
    }

    #[test]
    fn retries_one_transient_get_but_never_replays_post_or_http_status()
    -> Result<(), Box<dyn std::error::Error>> {
        use std::sync::Arc;
        use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

        let drop_listener = TcpListener::bind("127.0.0.1:0")?;
        let drop_addr = drop_listener.local_addr()?;
        let attempts = Arc::new(AtomicUsize::new(0));
        let stop = Arc::new(AtomicBool::new(false));
        let attempts_server = Arc::clone(&attempts);
        let stop_server = Arc::clone(&stop);
        let drop_server = std::thread::spawn(move || {
            for accepted in drop_listener.incoming() {
                if stop_server.load(Ordering::SeqCst) {
                    break;
                }
                if let Ok(mut stream) = accepted {
                    attempts_server.fetch_add(1, Ordering::SeqCst);
                    let mut byte = [0_u8; 1];
                    let _ = stream.read(&mut byte);
                    drop(stream);
                }
            }
        });

        let url = format!("http://{drop_addr}/usage");
        let started = Instant::now();
        let get = perform(local_request(url.clone(), "GET", 5_000, 1024));
        assert!(get.is_err());
        assert_eq!(attempts.load(Ordering::SeqCst), 2);
        assert!(started.elapsed() >= NETWORK_RETRY_DELAY);

        attempts.store(0, Ordering::SeqCst);
        let started = Instant::now();
        let mut post = local_request(url, "POST", 5_000, 1024);
        post.body = Some("fixture".to_owned());
        assert!(perform(post).is_err());
        assert_eq!(attempts.load(Ordering::SeqCst), 1);
        assert!(started.elapsed() < NETWORK_RETRY_DELAY);

        stop.store(true, Ordering::SeqCst);
        let _ = TcpStream::connect(drop_addr);
        let _ = drop_server.join();

        let listener = TcpListener::bind("127.0.0.1:0")?;
        let address = listener.local_addr()?;
        let server = std::thread::spawn(move || -> io::Result<()> {
            let (mut stream, _) = listener.accept()?;
            read_headers(&mut stream)?;
            respond(&mut stream, 503, b"busy")
        });
        let response = perform(local_request(
            format!("http://{address}/quota"),
            "GET",
            2_000,
            1024,
        ));
        assert_eq!(response.map(|value| value.status), Ok(503));
        server
            .join()
            .map_err(|_| io::Error::other("fixture panicked"))??;
        Ok(())
    }

    #[test]
    fn request_deadline_bounds_a_stalled_loopback_response()
    -> Result<(), Box<dyn std::error::Error>> {
        let _ = poracode_forge_http::tls_config().map_err(io::Error::other)?;
        let listener = TcpListener::bind("127.0.0.1:0")?;
        let address = listener.local_addr()?;
        // Leave the request queued until the client deadline expires.
        let started = Instant::now();
        let response = perform(local_request(
            format!("http://{address}/slow"),
            "GET",
            250,
            1024,
        ));
        assert!(matches!(response, Err("request-timeout")));
        assert!(started.elapsed() < Duration::from_millis(700));
        listener.set_nonblocking(true)?;
        let (mut stream, _) = listener.accept()?;
        stream.set_nonblocking(false)?;
        read_headers(&mut stream)?;
        assert!(matches!(listener.accept(), Err(e) if e.kind() == io::ErrorKind::WouldBlock));
        Ok(())
    }

    #[test]
    fn response_body_timeout_is_reported_as_timeout() -> Result<(), Box<dyn std::error::Error>> {
        let listener = TcpListener::bind("127.0.0.1:0")?;
        let address = listener.local_addr()?;
        let (release_tx, release_rx) = std::sync::mpsc::channel::<()>();
        let (accepted_tx, accepted_rx) = std::sync::mpsc::channel::<()>();
        let server = std::thread::spawn(move || -> io::Result<()> {
            let (mut stream, _) = listener.accept()?;
            let _ = accepted_tx.send(());
            read_headers(&mut stream)?;
            stream
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 4\r\nConnection: close\r\n\r\na")?;
            stream.flush()?;
            let _ = release_rx.recv_timeout(Duration::from_secs(5));
            Ok(())
        });
        let response = perform(local_request(
            format!("http://{address}/slow-body"),
            "GET",
            1_000,
            1024,
        ));
        let _ = release_tx.send(());
        if accepted_rx.try_recv().is_err() {
            let stream = TcpStream::connect_timeout(&address, Duration::from_secs(2))?;
            let _ = stream.shutdown(std::net::Shutdown::Both);
        }
        server
            .join()
            .map_err(|_| io::Error::other("fixture panicked"))??;
        assert!(matches!(response, Err("request-timeout")));
        Ok(())
    }

    #[test]
    fn response_body_is_bounded_before_returning() -> Result<(), Box<dyn std::error::Error>> {
        let listener = TcpListener::bind("127.0.0.1:0")?;
        let address = listener.local_addr()?;
        let server = std::thread::spawn(move || -> io::Result<()> {
            let (mut stream, _) = listener.accept()?;
            read_headers(&mut stream)?;
            respond(&mut stream, 200, b"four")
        });
        let response = perform(local_request(
            format!("http://{address}/large"),
            "GET",
            2_000,
            3,
        ));
        assert!(matches!(response, Err("response-too-large")));
        server
            .join()
            .map_err(|_| io::Error::other("fixture panicked"))??;
        Ok(())
    }
}
