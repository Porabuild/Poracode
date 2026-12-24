//! Bounded HTTPS transport for authenticated forge API calls.
//!
//! The caller validates redirects against the configured API root. This helper
//! never follows redirects, so credentials cannot be forwarded to another host.

use std::io::{self, Read, Write};
use std::time::Duration;

use base64::Engine;
use serde::{Deserialize, Serialize};
use ureq::tls::{Certificate, PemItem, RootCerts, TlsConfig, TlsProvider};
use ureq::{Proxy, ProxyProtocol};
use url::Url;

const MAX_REQUEST_BYTES: usize = 8 * 1024 * 1024;
const MAX_RESPONSE_BYTES: usize = 50 * 1024 * 1024;
const MAX_HEADER_BYTES: usize = 64 * 1024;
const MAX_REPLY_BYTES: usize = 68 * 1024 * 1024;
const REQUEST_TIMEOUT: Duration = Duration::from_secs(30);

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Request {
    url: String,
    method: String,
    headers: std::collections::BTreeMap<String, String>,
    #[serde(default)]
    body: Option<String>,
    #[serde(default)]
    proxy_url: Option<String>,
    #[serde(default)]
    no_proxy: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct Reply {
    ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    status: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    headers: Option<std::collections::BTreeMap<String, String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    body_base64: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<&'static str>,
}

/// Read one request and emit one response. Errors intentionally omit URL,
/// headers, request bodies, proxy credentials, and TLS diagnostics.
pub fn serve() -> Result<(), String> {
    serve_with_environment(false)
}

/// Serve one request using only proxy/CA configuration from this process's
/// environment. Intended for the distro-local Linux helper, never the Windows
/// supervisor process.
pub fn serve_distro_stdio() -> Result<(), String> {
    serve_with_environment(true)
}

fn serve_with_environment(distro_local: bool) -> Result<(), String> {
    let mut input = Vec::with_capacity(4096);
    io::stdin()
        .take((MAX_REQUEST_BYTES + 1) as u64)
        .read_to_end(&mut input)
        .map_err(|_| "unable to read forge HTTP request".to_owned())?;
    let reply = if input.len() > MAX_REQUEST_BYTES {
        error("request-too-large")
    } else {
        match serde_json::from_slice::<Request>(&input) {
            Ok(mut request) => {
                if distro_local && with_distro_environment(&mut request).is_err() {
                    error("invalid-request")
                } else {
                    fetch(request).unwrap_or_else(|_| error("request-failed"))
                }
            }
            Err(_) => error("invalid-request"),
        }
    };
    let mut output = serde_json::to_vec(&reply).map_err(|_| "unable to encode forge response")?;
    if output.len() > MAX_REPLY_BYTES {
        output = serde_json::to_vec(&error("response-too-large"))
            .map_err(|_| "unable to encode forge response")?;
    }
    output.push(b'\n');
    io::stdout()
        .write_all(&output)
        .and_then(|()| io::stdout().flush())
        .map_err(|_| "unable to write forge HTTP response".to_owned())
}

/// TLS configuration shared by native public HTTP transports. Platform roots
/// remain authoritative; NODE_EXTRA_CA_CERTS adds roots instead of replacing
/// them.
pub fn tls_config() -> Result<TlsConfig, String> {
    let builder = TlsConfig::builder().provider(TlsProvider::Rustls);
    let Some(extra_certificates) = extra_root_certificates()? else {
        return Ok(builder.root_certs(RootCerts::PlatformVerifier).build());
    };
    let mut certificates = rustls_native_certs::load_native_certs()
        .certs
        .into_iter()
        .map(|certificate| Certificate::from_der(certificate.as_ref()).to_owned())
        .collect::<Vec<_>>();
    certificates.extend(extra_certificates);
    if certificates.is_empty() {
        return Err("TLS trust store is empty".into());
    }
    Ok(builder
        .root_certs(RootCerts::Specific(certificates.into()))
        .build())
}

fn extra_root_certificates() -> Result<Option<Vec<Certificate<'static>>>, String> {
    let Some(path) = std::env::var("NODE_EXTRA_CA_CERTS")
        .ok()
        .filter(|value| !value.is_empty())
    else {
        return Ok(None);
    };
    let pem = std::fs::read(path).map_err(|_| "unable to read custom TLS roots")?;
    let certificates = ureq::tls::parse_pem(&pem)
        .filter_map(|item| match item {
            Ok(PemItem::Certificate(certificate)) => Some(certificate),
            _ => None,
        })
        .collect::<Vec<_>>();
    if certificates.is_empty() {
        return Err("custom TLS roots contain no certificates".into());
    }
    Ok(Some(certificates))
}

fn with_distro_environment(request: &mut Request) -> Result<(), &'static str> {
    if request.proxy_url.is_some() || request.no_proxy.is_some() {
        return Err("distro helper accepts only distro-local proxy settings");
    }
    if !node_environment_proxy_enabled() {
        return Ok(());
    }
    request.proxy_url = std::env::var("HTTPS_PROXY")
        .ok()
        .filter(|value| !value.is_empty())
        .or_else(|| {
            std::env::var("https_proxy")
                .ok()
                .filter(|value| !value.is_empty())
        });
    request.no_proxy = std::env::var("NO_PROXY")
        .ok()
        .filter(|value| !value.is_empty())
        .or_else(|| {
            std::env::var("no_proxy")
                .ok()
                .filter(|value| !value.is_empty())
        });
    Ok(())
}

fn node_environment_proxy_enabled() -> bool {
    std::env::var("NODE_USE_ENV_PROXY").is_ok_and(|value| value == "1")
        || std::env::var("NODE_OPTIONS").is_ok_and(|options| {
            options
                .split_ascii_whitespace()
                .any(|option| option == "--use-env-proxy")
        })
}

fn error(code: &'static str) -> Reply {
    Reply {
        ok: false,
        status: None,
        headers: None,
        body_base64: None,
        error: Some(code),
    }
}

fn matching_no_proxy_hosts<'a>(
    no_proxy: &'a str,
    target: &Url,
) -> Result<Vec<&'a str>, &'static str> {
    if no_proxy.len() > 16 * 1024 {
        return Err("invalid proxy bypass configuration");
    }
    let mut hosts = Vec::new();
    for entry in no_proxy
        .split(',')
        .map(str::trim)
        .filter(|entry| !entry.is_empty())
    {
        let (host, port) = match entry.rsplit_once(':') {
            Some((host, port))
                if !host.contains(':') && port.bytes().all(|byte| byte.is_ascii_digit()) =>
            {
                let port = port
                    .parse::<u16>()
                    .map_err(|_| "invalid proxy bypass port")?;
                (host, Some(port))
            }
            Some((host, port)) if host.starts_with('[') && host.contains(']') => {
                let port = port
                    .parse::<u16>()
                    .map_err(|_| "invalid proxy bypass port")?;
                (host, Some(port))
            }
            Some(_) if entry.matches(':').count() > 1 => (entry, None),
            Some(_) => return Err("unsupported proxy bypass entry"),
            None => (entry, None),
        };
        if port.is_none() || port == target.port_or_known_default() {
            hosts.push(host);
        }
    }
    Ok(hosts)
}

fn ip_range_bypasses_proxy(no_proxy: &str, target: &Url) -> bool {
    let Some(target) = target
        .host_str()
        .and_then(|host| host.parse::<std::net::IpAddr>().ok())
    else {
        return false;
    };
    no_proxy.split(',').map(str::trim).any(|entry| {
        let Some((first, last)) = entry.split_once('-') else {
            return false;
        };
        let (Ok(first), Ok(last)) = (
            first.parse::<std::net::IpAddr>(),
            last.parse::<std::net::IpAddr>(),
        ) else {
            return false;
        };
        match (target, first, last) {
            (
                std::net::IpAddr::V4(target),
                std::net::IpAddr::V4(first),
                std::net::IpAddr::V4(last),
            ) => first <= target && target <= last,
            (
                std::net::IpAddr::V6(target),
                std::net::IpAddr::V6(first),
                std::net::IpAddr::V6(last),
            ) => first <= target && target <= last,
            _ => false,
        }
    })
}

/// Build the proxy for one target URL using the forge HTTP transport's proxy
/// rules. IP range bypasses are resolved here because ureq's `no_proxy` list
/// accepts host patterns rather than address ranges.
pub fn proxy_for(
    url: &Url,
    proxy_url: Option<&str>,
    no_proxy: Option<&str>,
) -> Result<Option<Proxy>, String> {
    if no_proxy.is_some_and(|value| ip_range_bypasses_proxy(value, url)) {
        return Ok(None);
    }

    proxy_url
        .map(|value| {
            let parsed = Url::parse(value).map_err(|_| "invalid proxy configuration")?;
            if !matches!(parsed.scheme(), "http" | "https") || parsed.host_str().is_none() {
                return Err("unsupported proxy configuration");
            }
            if parsed.path() != "/" || parsed.query().is_some() || parsed.fragment().is_some() {
                return Err("invalid proxy configuration");
            }
            let protocol = match parsed.scheme() {
                "http" => ProxyProtocol::Http,
                "https" => ProxyProtocol::Https,
                _ => return Err("unsupported proxy configuration"),
            };
            let mut builder = Proxy::builder(protocol)
                .host(parsed.host_str().ok_or("invalid proxy configuration")?)
                .port(
                    parsed
                        .port_or_known_default()
                        .ok_or("invalid proxy configuration")?,
                );
            if !parsed.username().is_empty() || parsed.password().is_some() {
                let username = percent_encoding::percent_decode_str(parsed.username())
                    .decode_utf8()
                    .map_err(|_| "invalid proxy credentials")?;
                builder = builder.username(&username);
            }
            if let Some(password) = parsed.password() {
                let password = percent_encoding::percent_decode_str(password)
                    .decode_utf8()
                    .map_err(|_| "invalid proxy credentials")?;
                builder = builder.password(&password);
            }
            if let Some(no_proxy) = no_proxy {
                for host in matching_no_proxy_hosts(no_proxy, url)? {
                    builder = builder.no_proxy(host);
                }
            }
            builder.build().map_err(|_| "invalid proxy configuration")
        })
        .transpose()
        .map_err(str::to_owned)
}

fn fetch(request: Request) -> Result<Reply, String> {
    if request.url.len() > 16 * 1024 {
        return Err("URL is too large".into());
    }
    let url = Url::parse(&request.url).map_err(|_| "invalid URL")?;
    if url.scheme() != "https"
        || url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.fragment().is_some()
    {
        return Err("URL must be an HTTPS URL without user info or fragment".into());
    }
    if request.method.is_empty()
        || request.method.len() > 16
        || !request
            .method
            .bytes()
            .all(|byte| byte.is_ascii_uppercase() || byte == b'-')
    {
        return Err("invalid method".into());
    }
    if request.headers.len() > 128 {
        return Err("too many request headers".into());
    }
    let request_header_bytes = request
        .headers
        .iter()
        .map(|(name, value)| name.len().saturating_add(value.len()))
        .sum::<usize>();
    if request_header_bytes > MAX_HEADER_BYTES {
        return Err("request headers too large".into());
    }
    // Some forge APIs name what a DELETE removes in its body.
    if request.body.is_some()
        && !matches!(request.method.as_str(), "POST" | "PUT" | "PATCH" | "DELETE")
    {
        return Err("request body is not supported for this method".into());
    }

    let proxy = proxy_for(
        &url,
        request.proxy_url.as_deref(),
        request.no_proxy.as_deref(),
    )?;

    let agent: ureq::Agent = ureq::Agent::config_builder()
        .proxy(proxy)
        .http_status_as_error(false)
        .max_redirects(0)
        .max_idle_connections(0)
        .user_agent("")
        .accept("")
        .tls_config(tls_config()?)
        .timeout_global(Some(REQUEST_TIMEOUT))
        .build()
        .into();

    macro_rules! send_request {
        ($body:expr) => {{
            let mut builder = ureq::http::Request::builder()
                .method(request.method.as_str())
                .uri(url.as_str());
            for (name, value) in &request.headers {
                builder = builder.header(name.as_str(), value.as_str());
            }
            let message = builder.body($body).map_err(|_| "invalid request")?;
            agent.run(message).map_err(|_| "request failed")?
        }};
    }
    if !matches!(
        request.method.as_str(),
        "GET" | "HEAD" | "DELETE" | "OPTIONS" | "POST" | "PUT" | "PATCH"
    ) {
        return Err("unsupported method".into());
    }
    let response = match request.body {
        Some(body) => send_request!(body.into_bytes()),
        None => send_request!(()),
    };

    let status = response.status().as_u16();
    let mut headers = std::collections::BTreeMap::<String, String>::new();
    let mut header_size = 0usize;
    for (name, value) in response.headers().iter() {
        let value = value.to_str().map_err(|_| "invalid response header")?;
        header_size = header_size.saturating_add(name.as_str().len() + value.len());
        if header_size > MAX_HEADER_BYTES {
            return Err("response headers too large".into());
        }
        let key = name.as_str().to_ascii_lowercase();
        headers
            .entry(key)
            .and_modify(|existing| {
                existing.push_str(", ");
                existing.push_str(value);
            })
            .or_insert_with(|| value.to_owned());
    }

    let mut body = Vec::with_capacity(64 * 1024);
    let mut response_body = response.into_body();
    response_body
        .as_reader()
        .take((MAX_RESPONSE_BYTES + 1) as u64)
        .read_to_end(&mut body)
        .map_err(|_| "response read failed")?;
    if body.len() > MAX_RESPONSE_BYTES {
        return Err("response too large".into());
    }
    Ok(Reply {
        ok: true,
        status: Some(status),
        headers: Some(headers),
        body_base64: Some(base64::engine::general_purpose::STANDARD.encode(body)),
        error: None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_non_https_and_credential_bearing_urls() {
        for url in [
            "http://forge.example/api",
            "https://user:secret@forge.example/api",
            "https://forge.example/api#token",
        ] {
            let request = Request {
                url: url.into(),
                method: "GET".into(),
                headers: Default::default(),
                body: None,
                proxy_url: None,
                no_proxy: None,
            };
            assert!(fetch(request).is_err());
        }
    }

    #[test]
    fn a_delete_may_carry_a_body_and_a_read_may_not() {
        let send = |method: &str| {
            fetch(Request {
                url: "https://127.0.0.1:1/api".into(),
                method: method.into(),
                headers: Default::default(),
                body: Some("{}".into()),
                proxy_url: None,
                no_proxy: None,
            })
            .err()
        };
        assert_eq!(
            send("GET").as_deref(),
            Some("request body is not supported for this method")
        );
        // Nothing listens there, so the request got as far as being sent.
        assert_eq!(send("DELETE").as_deref(), Some("request failed"));
    }

    #[test]
    fn rejects_unsupported_proxy_schemes() {
        let request = Request {
            url: "https://forge.example/api".into(),
            method: "GET".into(),
            headers: Default::default(),
            body: None,
            proxy_url: Some("socks5://proxy.example:1080".into()),
            no_proxy: None,
        };
        assert!(fetch(request).is_err());
    }

    #[test]
    fn matches_port_qualified_no_proxy_entries_to_the_target_port()
    -> Result<(), Box<dyn std::error::Error>> {
        let target = Url::parse("https://forge.example/api")?;
        assert_eq!(
            matching_no_proxy_hosts("forge.example:443,internal.example:80,.corp", &target)?,
            vec!["forge.example", ".corp"]
        );
        Ok(())
    }

    #[test]
    fn bypasses_proxy_for_ip_ranges() -> Result<(), Box<dyn std::error::Error>> {
        let target = Url::parse("https://192.168.1.40/api")?;
        assert!(ip_range_bypasses_proxy(
            "192.168.1.1-192.168.1.100",
            &target
        ));
        assert!(!ip_range_bypasses_proxy(
            "192.168.1.1-192.168.1.20",
            &target
        ));
        Ok(())
    }

    #[test]
    fn distro_helper_rejects_caller_supplied_proxy_configuration() {
        let mut request = Request {
            url: "https://forge.example/api".into(),
            method: "GET".into(),
            headers: Default::default(),
            body: None,
            proxy_url: Some("http://windows-proxy.example:8080".into()),
            no_proxy: None,
        };
        assert!(with_distro_environment(&mut request).is_err());
    }
}
