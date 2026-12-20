use http_body_util::{BodyExt, Full, Limited};
use hyper::body::{Bytes, Incoming};
use hyper::client::conn::http1;
use hyper::header::{ALLOW, AUTHORIZATION, CACHE_CONTROL, CONTENT_TYPE, HOST, ORIGIN};
use hyper::{Method, Request, Response, StatusCode, Uri};
use hyper_util::rt::TokioIo;
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::time::Duration;

const MAX_REQUEST_BYTES: usize = 1024 * 1024;
const MAX_RESPONSE_BYTES: usize = 16 * 1024 * 1024;
const BODY_DEADLINE: Duration = Duration::from_secs(30);
const UPSTREAM_DEADLINE: Duration = Duration::from_secs(120);

pub(super) async fn proxy(req: Request<Incoming>) -> Response<Full<Bytes>> {
    if req.method() == Method::OPTIONS {
        return preflight(req.headers().get(ORIGIN));
    }
    if req.method() == Method::GET {
        return empty_response(StatusCode::METHOD_NOT_ALLOWED, Some((ALLOW, "POST")));
    }
    if req.method() != Method::POST {
        return json_response(
            StatusCode::METHOD_NOT_ALLOWED,
            br#"{"error":"method not allowed"}"#,
        );
    }

    let content_type = req.headers().get(CONTENT_TYPE).cloned();
    let session_id = req.headers().get("mcp-session-id").cloned();
    let (uri, token) = match resolve_upstream().await {
        Ok(value) => value,
        Err(()) => {
            return rpc_error(
                StatusCode::SERVICE_UNAVAILABLE,
                "browser MCP upstream unavailable",
            );
        }
    };
    let body = match tokio::time::timeout(
        BODY_DEADLINE,
        Limited::new(req.into_body(), MAX_REQUEST_BYTES).collect(),
    )
    .await
    {
        Ok(Ok(body)) => body.to_bytes(),
        Ok(Err(_)) => {
            return rpc_error(
                StatusCode::PAYLOAD_TOO_LARGE,
                "browser MCP proxy request failed",
            );
        }
        Err(_) => {
            return rpc_error(
                StatusCode::REQUEST_TIMEOUT,
                "browser MCP proxy request failed",
            );
        }
    };
    dispatch(uri, token, body, content_type, session_id).await
}

async fn dispatch(
    uri: Uri,
    token: String,
    body: Bytes,
    content_type: Option<hyper::header::HeaderValue>,
    session_id: Option<hyper::header::HeaderValue>,
) -> Response<Full<Bytes>> {
    let Some(authority) = uri.authority() else {
        return upstream_error();
    };
    let Some(port) = authority.port_u16() else {
        return upstream_error();
    };
    let Ok(host) = authority.host().parse::<IpAddr>() else {
        return upstream_error();
    };
    let address = SocketAddr::new(host, port);
    let stream = match tokio::time::timeout(
        UPSTREAM_DEADLINE,
        tokio::net::TcpStream::connect(address),
    )
    .await
    {
        Ok(Ok(stream)) => stream,
        _ => return upstream_error(),
    };
    let (mut sender, connection) = match tokio::time::timeout(
        UPSTREAM_DEADLINE,
        http1::handshake::<_, Full<Bytes>>(TokioIo::new(stream)),
    )
    .await
    {
        Ok(Ok(connection)) => connection,
        _ => return upstream_error(),
    };
    tokio::spawn(async move {
        let _ = connection.await;
    });
    let request_uri = uri
        .path_and_query()
        .map(|value| value.as_str())
        .unwrap_or("/mcp");
    let mut builder = Request::builder().method(Method::POST).uri(request_uri);
    let Some(headers) = builder.headers_mut() else {
        return upstream_error();
    };
    let Ok(auth) = hyper::header::HeaderValue::from_str(&format!("Bearer {token}")) else {
        return rpc_error(
            StatusCode::SERVICE_UNAVAILABLE,
            "browser MCP upstream unavailable",
        );
    };
    headers.insert(AUTHORIZATION, auth);
    let Ok(host_header) = hyper::header::HeaderValue::from_str(authority.as_str()) else {
        return upstream_error();
    };
    headers.insert(HOST, host_header);
    headers.insert(
        CONTENT_TYPE,
        content_type.unwrap_or_else(|| hyper::header::HeaderValue::from_static("application/json")),
    );
    if let Some(session_id) = session_id {
        headers.insert("mcp-session-id", session_id);
    }
    let Ok(request) = builder.body(Full::new(body)) else {
        return upstream_error();
    };
    // A single request is dispatched. Hyper does not follow redirects, and a
    // failed request is never replayed because delivery may already have occurred.
    let response = match tokio::time::timeout(UPSTREAM_DEADLINE, sender.send_request(request)).await
    {
        Ok(Ok(response)) => response,
        _ => return upstream_error(),
    };
    let status = response.status();
    let content_type = response.headers().get(CONTENT_TYPE).cloned();
    let cache_control = response.headers().get(CACHE_CONTROL).cloned();
    let session_id = response.headers().get("mcp-session-id").cloned();
    let body = match tokio::time::timeout(
        BODY_DEADLINE,
        Limited::new(response.into_body(), MAX_RESPONSE_BYTES).collect(),
    )
    .await
    {
        Ok(Ok(body)) => body.to_bytes(),
        _ => return upstream_error(),
    };
    let mut out = Response::new(Full::new(body));
    *out.status_mut() = status;
    if let Some(value) = content_type {
        out.headers_mut().insert(CONTENT_TYPE, value);
    }
    if let Some(value) = cache_control {
        out.headers_mut().insert(CACHE_CONTROL, value);
    }
    if let Some(value) = session_id {
        out.headers_mut().insert("mcp-session-id", value);
    }
    out
}

async fn resolve_upstream() -> Result<(Uri, String), ()> {
    let raw = std::env::var("PORACODE_BROWSER_MCP_URL").map_err(|_| ())?;
    let token = std::env::var("PORACODE_BROWSER_MCP_TOKEN").map_err(|_| ())?;
    if token.trim().is_empty() {
        return Err(());
    }
    let configured: Uri = raw.parse().map_err(|_| ())?;
    if configured.scheme_str() != Some("http") {
        return Err(());
    }
    let authority = configured.authority().ok_or(())?;
    if authority.as_str().contains('@') || authority.port_u16().is_none() {
        return Err(());
    }
    let host = authority.host();
    if host != "localhost" && host != "127.0.0.1" {
        return Err(());
    }
    let port = authority.port_u16().ok_or(())?;
    let path = format!("{}/mcp", configured.path().trim_end_matches('/'));
    let query = configured
        .query()
        .map(|q| format!("?{q}"))
        .unwrap_or_default();
    let mut target: IpAddr = Ipv4Addr::LOCALHOST.into();
    // The default route is a Windows host endpoint only in explicit NAT mode.
    // In mirrored or unknown modes the gateway can be a LAN router, so the
    // token must remain pinned to loopback.
    if tokio::time::timeout(Duration::from_secs(3), networking_mode())
        .await
        .ok()
        .flatten()
        .as_deref()
        == Some("nat")
    {
        if let Some(gateway) = tokio::time::timeout(Duration::from_secs(3), default_gateway())
            .await
            .ok()
            .flatten()
        {
            target = gateway;
        } else {
            return Err(());
        }
    }
    let uri: Uri = format!("http://{target}:{port}{path}{query}")
        .parse()
        .map_err(|_| ())?;
    Ok((uri, token))
}

async fn networking_mode() -> Option<String> {
    let output = tokio::process::Command::new("wslinfo")
        .kill_on_drop(true)
        .env_clear()
        .env("PATH", "/usr/bin:/bin:/usr/sbin:/sbin")
        .arg("--networking-mode")
        .output()
        .await
        .ok()?;
    if !output.status.success() {
        return None;
    }
    Some(
        String::from_utf8_lossy(&output.stdout)
            .trim()
            .to_ascii_lowercase(),
    )
}

async fn default_gateway() -> Option<IpAddr> {
    let output = tokio::process::Command::new("ip")
        .kill_on_drop(true)
        .env_clear()
        .env("PATH", "/usr/bin:/bin:/usr/sbin:/sbin")
        .args(["route", "show", "default"])
        .output()
        .await
        .ok()?;
    if !output.status.success() {
        return None;
    }
    for line in String::from_utf8_lossy(&output.stdout).lines() {
        let mut parts = line.split_whitespace();
        if parts.next() != Some("default") || parts.next() != Some("via") {
            continue;
        }
        let Some(address) = parts.next().and_then(|part| part.parse::<IpAddr>().ok()) else {
            continue;
        };
        let IpAddr::V4(address) = address else {
            continue;
        };
        if address.is_private() && !address.is_loopback() && !address.is_unspecified() {
            return Some(IpAddr::V4(address));
        }
    }
    None
}

fn preflight(origin: Option<&hyper::header::HeaderValue>) -> Response<Full<Bytes>> {
    let mut response = empty_response(StatusCode::NO_CONTENT, None);
    if let Some(origin) = origin.filter(|value| value.to_str().is_ok_and(is_local_origin)) {
        response
            .headers_mut()
            .insert("access-control-allow-origin", origin.clone());
        response.headers_mut().insert(
            "access-control-allow-headers",
            hyper::header::HeaderValue::from_static(
                "Authorization, X-Poracode-Token, Content-Type, Mcp-Session-Id",
            ),
        );
        response.headers_mut().insert(
            "access-control-allow-methods",
            hyper::header::HeaderValue::from_static("POST, GET, OPTIONS"),
        );
    }
    response
}

fn is_local_origin(raw: &str) -> bool {
    let Ok(uri) = raw.parse::<Uri>() else {
        return false;
    };
    matches!(uri.scheme_str(), Some("http" | "https"))
        && uri.authority().is_some_and(|authority| {
            !authority.as_str().contains('@')
                && matches!(authority.host(), "localhost" | "127.0.0.1" | "[::1]")
        })
}

fn empty_response(
    status: StatusCode,
    header: Option<(hyper::header::HeaderName, &'static str)>,
) -> Response<Full<Bytes>> {
    let mut response = Response::new(Full::new(Bytes::new()));
    *response.status_mut() = status;
    if let Some((name, value)) = header {
        response
            .headers_mut()
            .insert(name, hyper::header::HeaderValue::from_static(value));
    }
    response
}

fn json_response(status: StatusCode, body: &'static [u8]) -> Response<Full<Bytes>> {
    let mut response = Response::new(Full::new(Bytes::from_static(body)));
    *response.status_mut() = status;
    response.headers_mut().insert(
        CONTENT_TYPE,
        hyper::header::HeaderValue::from_static("application/json"),
    );
    response
}

fn upstream_error() -> Response<Full<Bytes>> {
    rpc_error(
        StatusCode::BAD_GATEWAY,
        "browser MCP upstream request failed",
    )
}

fn rpc_error(status: StatusCode, message: &'static str) -> Response<Full<Bytes>> {
    let body = format!(
        "{{\"jsonrpc\":\"2.0\",\"id\":null,\"error\":{{\"code\":-32000,\"message\":\"{message}\"}}}}"
    );
    let mut response = Response::new(Full::new(Bytes::from(body)));
    *response.status_mut() = status;
    response.headers_mut().insert(
        CONTENT_TYPE,
        hyper::header::HeaderValue::from_static("application/json"),
    );
    response
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    #[allow(clippy::unwrap_used)]
    async fn dispatch_forwards_authenticated_request_and_session() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let upstream = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut request = Vec::new();
            let mut chunk = [0; 4096];
            loop {
                let count = socket.read(&mut chunk).await.unwrap();
                assert!(count > 0);
                request.extend_from_slice(&chunk[..count]);
                if request.ends_with(b"{\"method\":\"initialize\"}") {
                    break;
                }
            }
            let text = String::from_utf8(request).unwrap();
            assert!(text.starts_with("POST /mcp HTTP/1.1"));
            assert!(
                text.to_ascii_lowercase()
                    .contains("authorization: bearer synthetic-token")
            );
            assert!(
                text.to_ascii_lowercase()
                    .contains("mcp-session-id: agent-session")
            );
            let body = b"{\"jsonrpc\":\"2.0\",\"id\":41,\"result\":{\"ok\":true}}";
            let head = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nMcp-Session-Id: fixture-session\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                body.len()
            );
            socket.write_all(head.as_bytes()).await.unwrap();
            socket.write_all(body).await.unwrap();
        });
        let response = dispatch(
            format!("http://{address}/mcp").parse().unwrap(),
            "synthetic-token".into(),
            Bytes::from_static(b"{\"method\":\"initialize\"}"),
            None,
            Some(hyper::header::HeaderValue::from_static("agent-session")),
        )
        .await;
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(
            response.headers().get("mcp-session-id").unwrap(),
            "fixture-session"
        );
        let body = response.into_body().collect().await.unwrap().to_bytes();
        assert_eq!(
            serde_json::from_slice::<serde_json::Value>(&body).unwrap()["id"],
            41
        );
        upstream.await.unwrap();
    }

    #[test]
    fn localhost_origin_only() {
        assert!(is_local_origin("http://localhost:3000"));
        assert!(is_local_origin("https://127.0.0.1"));
        assert!(!is_local_origin("http://localhost.attacker.test"));
        assert!(!is_local_origin("http://user@localhost"));
    }

    #[test]
    fn errors_are_json_and_keep_status() {
        let response = rpc_error(
            StatusCode::BAD_GATEWAY,
            "browser MCP upstream request failed",
        );
        assert_eq!(response.status(), StatusCode::BAD_GATEWAY);
        assert_eq!(
            response
                .headers()
                .get(CONTENT_TYPE)
                .and_then(|value| value.to_str().ok()),
            Some("application/json")
        );
    }
}
