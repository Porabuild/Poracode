//! Bounded public HTTPS fetches for link preview metadata.
use http_body_util::{BodyExt, Empty};
use hyper::{Request, body::Bytes, client::conn::http1, header};
use hyper_util::rt::TokioIo;
use rustls::{ClientConfig, RootCertStore, pki_types::ServerName};
use serde_json::{Value, json};
use std::{
    net::{IpAddr, Ipv4Addr, SocketAddr},
    sync::{Arc, OnceLock},
    time::Duration,
};
use tokio::{
    net::{TcpStream, lookup_host},
    time::timeout,
};
use tokio_rustls::TlsConnector;
use url::Url;

const MAX_HTML_BYTES: usize = 256 * 1024;
const MAX_REDIRECTS: usize = 2;
const REQUEST_TIMEOUT: Duration = Duration::from_secs(5);

pub(crate) fn fetch(
    value: &str,
    mut closed: tokio::sync::watch::Receiver<()>,
) -> Result<Value, String> {
    let url = Url::parse(value).map_err(|_| "invalid link preview URL")?;
    let html=tokio::runtime::Handle::current().block_on(async move {
        tokio::select! {
            biased;
            _ = closed.changed()=>Err("link preview cancelled".to_owned()),
            result=timeout(REQUEST_TIMEOUT,fetch_redirects(url))=>result.map_err(|_|"link preview request timed out")?,
        }
    })?;
    Ok(json!({"html":html}))
}

/// Fetch from a thread that has no runtime of its own to drive the request.
pub(crate) fn fetch_blocking(value: &str) -> Result<String, String> {
    let url = Url::parse(value).map_err(|_| "invalid link preview URL")?;
    drive_on_own_runtime(async move {
        timeout(REQUEST_TIMEOUT, fetch_redirects(url))
            .await
            .map_err(|_| "link preview request timed out".to_owned())?
    })?
}

/// The runtime itself must block on the future: `Handle::block_on` leaves a
/// current-thread runtime's sockets and timers undriven, so it never returns.
/// The thread keeps this callable from inside another runtime.
fn drive_on_own_runtime<F>(future: F) -> Result<F::Output, String>
where
    F: Future + Send,
    F::Output: Send,
{
    std::thread::scope(|scope| {
        scope
            .spawn(|| {
                tokio::runtime::Builder::new_current_thread()
                    .enable_all()
                    .build()
                    .map(|runtime| runtime.block_on(future))
                    .map_err(|error| format!("Failed to build link preview runtime: {error}"))
            })
            .join()
            .map_err(|_| "Link preview worker thread failed".to_owned())?
    })
}

async fn fetch_redirects(mut url: Url) -> Result<String, String> {
    validate_url(&url)?;
    for redirects in 0..=MAX_REDIRECTS {
        let response = fetch_once(&url).await?;
        if (300..400).contains(&response.status)
            && redirects < MAX_REDIRECTS
            && let Some(location) = response.location.as_deref()
        {
            url = redirect_target(&url, location)?;
            continue;
        }
        if response.status == 200 && is_html_content_type(response.content_type.as_deref()) {
            return Ok(String::from_utf8_lossy(&response.body).into_owned());
        }
        break;
    }
    Ok(String::new())
}

struct Response {
    status: u16,
    content_type: Option<String>,
    location: Option<String>,
    body: Vec<u8>,
}

async fn fetch_once(url: &Url) -> Result<Response, String> {
    let host = url.host_str().ok_or("link preview URL has no host")?;
    let address = resolve_public_ipv4(host).await?;
    let stream = TcpStream::connect(SocketAddr::new(IpAddr::V4(address), 443))
        .await
        .map_err(|_| "link preview connection failed")?;

    let tls = client_tls_config()?
        .connect(
            ServerName::try_from(host.to_owned()).map_err(|_| "invalid TLS server name")?,
            stream,
        )
        .await
        .map_err(|_| "link preview TLS handshake failed")?;
    let (mut sender, connection) = http1::handshake(TokioIo::new(tls))
        .await
        .map_err(|_| "link preview HTTP handshake failed")?;
    tokio::spawn(async move {
        let _ = connection.await;
    });

    let mut target = url.path().to_owned();
    if target.is_empty() {
        target.push('/');
    }
    if let Some(query) = url.query() {
        target.push('?');
        target.push_str(query);
    }
    let request = Request::builder()
        .method("GET")
        .uri(target)
        .header(header::HOST, host)
        .header(header::ACCEPT, "text/html,application/xhtml+xml")
        .header(header::ACCEPT_ENCODING, "identity")
        .header(header::USER_AGENT, "Poracode-Link-Preview/1.0")
        .header(header::CONNECTION, "close")
        .body(Empty::<Bytes>::new())
        .map_err(|_| "unable to build link preview request")?;
    let response = sender
        .send_request(request)
        .await
        .map_err(|_| "link preview request failed")?;
    let status = response.status().as_u16();
    let content_type = response
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .map(str::to_owned);
    let location = response
        .headers()
        .get(header::LOCATION)
        .and_then(|value| value.to_str().ok())
        .map(str::to_owned);
    let mut body = Vec::new();
    if (300..400).contains(&status)
        || status != 200
        || !is_html_content_type(content_type.as_deref())
    {
        return Ok(Response {
            status,
            content_type,
            location,
            body,
        });
    }
    let mut incoming = response.into_body();
    while let Some(frame) = incoming.frame().await {
        let frame = frame.map_err(|_| "link preview response read failed")?;
        if let Ok(data) = frame.into_data()
            && !append_html_chunk(&mut body, data.as_ref())
        {
            break;
        }
    }
    Ok(Response {
        status,
        content_type,
        location,
        body,
    })
}

fn redirect_target(current: &Url, location: &str) -> Result<Url, String> {
    let next = current
        .join(location)
        .map_err(|_| "invalid link preview redirect")?;
    validate_url(&next)?;
    Ok(next)
}

fn append_html_chunk(body: &mut Vec<u8>, chunk: &[u8]) -> bool {
    if body.len().saturating_add(chunk.len()) > MAX_HTML_BYTES {
        return false;
    }
    body.extend_from_slice(chunk);
    !contains_head_end(chunk)
}

pub(super) fn client_tls_config() -> Result<TlsConnector, String> {
    static CONFIG: OnceLock<Result<Arc<ClientConfig>, String>> = OnceLock::new();
    CONFIG
        .get_or_init(|| {
            let mut roots = RootCertStore::empty();
            for certificate in rustls_native_certs::load_native_certs().certs {
                let _ = roots.add(certificate);
            }
            if roots.is_empty() {
                return Err("system TLS trust store is empty".into());
            }
            let provider = Arc::new(rustls::crypto::aws_lc_rs::default_provider());
            let config = ClientConfig::builder_with_provider(provider)
                .with_protocol_versions(&[&rustls::version::TLS13, &rustls::version::TLS12])
                .map_err(|_| "unable to configure TLS protocol versions")?
                .with_root_certificates(roots)
                .with_no_client_auth();
            Ok(Arc::new(config))
        })
        .clone()
        .map(TlsConnector::from)
}

pub(super) async fn resolve_public_ipv4(host: &str) -> Result<Ipv4Addr, String> {
    let addresses = lookup_host((host, 443))
        .await
        .map_err(|_| "link preview DNS lookup failed")?;
    let ip = addresses
        .filter_map(|address| match address.ip() {
            IpAddr::V4(ip) => Some(ip),
            IpAddr::V6(_) => None,
        })
        .next()
        .ok_or("link preview host did not resolve to IPv4")?;
    if is_blocked_ipv4(ip) {
        return Err("link preview host resolved to a blocked IPv4 address".into());
    }
    Ok(ip)
}

fn validate_url(url: &Url) -> Result<(), String> {
    if url.scheme() != "https"
        || !url.username().is_empty()
        || url.password().is_some()
        || url.port().is_some()
        || url
            .host_str()
            .is_none_or(|host| host.starts_with('[') || host.parse::<IpAddr>().is_ok())
    {
        return Err("unsupported link preview URL".into());
    }
    Ok(())
}

fn is_blocked_ipv4(ip: Ipv4Addr) -> bool {
    let [a, b, c, _] = ip.octets();
    a == 0
        || a == 10
        || a == 127
        || (a == 100 && (64..=127).contains(&b))
        || (a == 169 && b == 254)
        || (a == 172 && (16..=31).contains(&b))
        || (a == 192 && (b == 168 || (b == 0 && (c == 0 || c == 2))))
        || (a == 198 && ((b == 18 || b == 19) || (b == 51 && c == 100)))
        || (a == 203 && b == 0 && c == 113)
        || a >= 224
}

fn is_html_content_type(value: Option<&str>) -> bool {
    value.is_some_and(|value| {
        let value = value.to_ascii_lowercase();
        value.starts_with("text/html") || value.contains("application/xhtml+xml")
    })
}

fn contains_head_end(chunk: &[u8]) -> bool {
    let lower = String::from_utf8_lossy(chunk).to_ascii_lowercase();
    let bytes = lower.as_bytes();
    bytes.windows(6).enumerate().any(|(start, window)| {
        if window != b"</head" {
            return false;
        }
        let mut end = start + window.len();
        while bytes.get(end).is_some_and(u8::is_ascii_whitespace) {
            end += 1;
        }
        bytes.get(end) == Some(&b'>')
    })
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn dropped_generation_cancels_before_dns() -> Result<(), tokio::task::JoinError> {
        let (sender, closed) = tokio::sync::watch::channel(());
        drop(sender);
        let result =
            tokio::task::spawn_blocking(move || fetch("https://preview.invalid/", closed)).await?;
        assert_eq!(result, Err("link preview cancelled".into()));
        Ok(())
    }

    #[test]
    fn blocking_fetch_runtime_drives_timers_and_sockets() {
        let (sender, receiver) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let _ = sender.send(drive_on_own_runtime(async {
                let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
                let address = listener.local_addr()?;
                let (connected, accepted) =
                    tokio::join!(TcpStream::connect(address), listener.accept());
                connected?;
                accepted?;
                let timer = timeout(Duration::from_millis(10), std::future::pending::<()>());
                Ok::<_, std::io::Error>(timer.await.is_err())
            }));
        });
        let outcome = receiver
            .recv_timeout(Duration::from_secs(10))
            .expect("the runtime must drive its own sockets and timers");
        assert!(matches!(outcome, Ok(Ok(true))), "{outcome:?}");
    }

    #[tokio::test]
    async fn blocking_fetch_runs_inside_another_runtime() {
        let result = fetch_blocking("https://127.0.0.1/");
        assert_eq!(result, Err("unsupported link preview URL".into()));
    }

    #[test]
    fn rejects_unsafe_url_shapes() -> Result<(), String> {
        for value in [
            "http://example.com/",
            "https://user@example.com/",
            "https://example.com:8443/",
            "https://127.0.0.1/",
            "https://[::1]/",
        ] {
            let url = Url::parse(value).map_err(|error| error.to_string())?;
            assert!(validate_url(&url).is_err(), "accepted {value}");
        }
        validate_url(&Url::parse("https://example.com/a?q=1").map_err(|e| e.to_string())?)
    }

    #[test]
    fn blocks_private_and_special_ipv4_ranges() -> Result<(), String> {
        for value in [
            "0.1.2.3",
            "10.1.2.3",
            "100.64.0.1",
            "127.0.0.1",
            "169.254.1.1",
            "172.31.1.1",
            "192.0.2.1",
            "192.168.1.1",
            "198.18.0.1",
            "198.51.100.1",
            "203.0.113.1",
            "224.0.0.1",
        ] {
            let ip = value
                .parse()
                .map_err(|error| format!("invalid test IP: {error}"))?;
            assert!(is_blocked_ipv4(ip), "did not block {value}");
        }
        for value in [
            "8.8.8.8",
            "1.1.1.1",
            "100.128.0.1",
            "172.32.0.1",
            "198.20.0.1",
        ] {
            let ip = value
                .parse()
                .map_err(|error| format!("invalid test IP: {error}"))?;
            assert!(!is_blocked_ipv4(ip), "blocked public {value}");
        }
        Ok(())
    }

    #[test]
    fn accepts_html_content_types_and_rejects_other_types() {
        assert!(is_html_content_type(Some("text/html; charset=utf-8")));
        assert!(is_html_content_type(Some("application/xhtml+xml")));
        assert!(!is_html_content_type(Some("application/json")));
        assert!(!is_html_content_type(None));
    }

    #[test]
    fn validates_each_redirect_and_resolves_relative_locations() -> Result<(), String> {
        let start = Url::parse("https://example.com/path/page").map_err(|e| e.to_string())?;
        assert_eq!(
            redirect_target(&start, "../next")?.as_str(),
            "https://example.com/next"
        );
        assert!(redirect_target(&start, "http://example.com/").is_err());
        assert!(redirect_target(&start, "https://127.0.0.1/").is_err());
        Ok(())
    }

    #[test]
    fn caps_body_and_only_recognizes_head_end_within_chunk() {
        assert!(!contains_head_end(b"<html><head>"));
        assert!(contains_head_end(b"</HEAD>"));
        assert!(contains_head_end(b"</head \n>"));
        assert!(!contains_head_end(b"</head data>"));
        let mut body = vec![b'x'; MAX_HTML_BYTES - 1];
        assert!(append_html_chunk(&mut body, b"y"));
        assert_eq!(body.len(), MAX_HTML_BYTES);
        assert!(!append_html_chunk(&mut body, b"z"));
        assert_eq!(body.len(), MAX_HTML_BYTES);
        let mut head = Vec::new();
        assert!(!append_html_chunk(&mut head, b"<head></head >more"));
        assert_eq!(head, b"<head></head >more");
        assert_eq!(MAX_HTML_BYTES, 256 * 1024);
        assert_eq!(MAX_REDIRECTS, 2);
        assert_eq!(REQUEST_TIMEOUT, Duration::from_secs(5));
    }
}
