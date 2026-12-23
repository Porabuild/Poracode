//! Shared OAuth sign-ins behind a loopback relay. An agent gets a stable,
//! per-server local bearer, so its configuration holds no upstream token and
//! every connection uses the current, refreshed one. HTTP, SSE and their
//! protocol negotiation pass through.

use std::collections::{BTreeMap, HashMap, VecDeque};
use std::convert::Infallible;
use std::net::{Ipv4Addr, SocketAddr};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock, PoisonError, Weak};
use std::time::Duration;

use aws_lc_rs::constant_time::verify_slices_are_equal;
use http_body_util::{BodyExt, Empty, StreamBody, combinators::UnsyncBoxBody};
use hyper::body::{Body, Bytes, Frame, Incoming};
use hyper::header::{self, HeaderMap, HeaderName, HeaderValue};
use hyper::service::service_fn;
use hyper::{Method, Request, Response, StatusCode, Uri};
use hyper_util::rt::{TokioIo, TokioTimer};
use serde_json::json;
use tokio::io::{AsyncRead, AsyncWrite};
use tokio::net::{TcpListener, TcpStream};
use tokio::runtime::Runtime;
use tokio::sync::Semaphore;
use url::{Host, Url};
use uuid::Uuid;

use super::McpService;
use crate::native_supervisor::user_mcp::{UserMcpServer, UserMcpTransport};

const MAX_CONNECTIONS: usize = 128;
const MAX_ROUTE_TARGETS: usize = 64;
const MAX_SSE_ENDPOINT_BYTES: usize = 64 * 1024;
const CONNECT_TIMEOUT: Duration = Duration::from_secs(30);
const RESPONSE_TIMEOUT: Duration = Duration::from_secs(300);

type RelayBody = UnsyncBoxBody<Bytes, std::io::Error>;

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

struct Route {
    id: String,
    /// What the route was made for, so the same server keeps its address.
    key: String,
    url: Url,
    sse: bool,
    headers: BTreeMap<String, String>,
    token: String,
    version: u64,
    targets: Mutex<HashMap<String, Url>>,
}

#[derive(Default)]
struct Shared {
    service: OnceLock<Weak<McpService>>,
    routes: Mutex<HashMap<String, Arc<Route>>>,
    /// Bumped when an account changes; routes made before are refused.
    versions: Mutex<HashMap<String, u64>>,
}

impl Shared {
    fn version(&self, url: &str) -> u64 {
        lock(&self.versions).get(url).copied().unwrap_or(0)
    }

    fn current(&self, route: &Route) -> bool {
        route.version == self.version(route.url.as_str())
    }
}

#[derive(Default)]
struct Listeners {
    runtime: Option<Runtime>,
    loopback: Option<u16>,
    /// Reachable from a distribution, which may not share the loopback.
    exposed: Option<u16>,
}

#[derive(Default)]
pub(super) struct OAuthRelay {
    shared: Arc<Shared>,
    listeners: Mutex<Listeners>,
}

impl OAuthRelay {
    /// The signed-in account behind `url` changed.
    pub(super) fn invalidate(&self, url: &str) {
        *lock(&self.shared.versions)
            .entry(url.to_owned())
            .or_default() += 1;
        // Route keys hold the parsed form.
        if let Ok(parsed) = Url::parse(url)
            && parsed.as_str() != url
        {
            *lock(&self.shared.versions)
                .entry(parsed.into())
                .or_default() += 1;
        }
    }

    pub(super) fn close(&self) {
        let mut listeners = lock(&self.listeners);
        if let Some(runtime) = listeners.runtime.take() {
            runtime.shutdown_background();
        }
        listeners.loopback = None;
        listeners.exposed = None;
        lock(&self.shared.routes).clear();
    }

    fn port(&self, exposed: bool) -> Result<u16, String> {
        let mut listeners = lock(&self.listeners);
        let current = if exposed {
            listeners.exposed
        } else {
            listeners.loopback
        };
        if let Some(port) = current {
            return Ok(port);
        }
        if listeners.runtime.is_none() {
            let runtime = tokio::runtime::Builder::new_multi_thread()
                .worker_threads(1)
                .thread_name("mcp-oauth-relay")
                .enable_all()
                .build()
                .map_err(|error| error.to_string())?;
            listeners.runtime = Some(runtime);
        }
        let ip = if exposed && cfg!(windows) {
            Ipv4Addr::UNSPECIFIED
        } else {
            Ipv4Addr::LOCALHOST
        };
        let listener = std::net::TcpListener::bind(SocketAddr::from((ip, 0)))
            .and_then(|listener| {
                listener.set_nonblocking(true)?;
                Ok(listener)
            })
            .map_err(|error| format!("MCP relay failed to listen: {error}"))?;
        let port = listener
            .local_addr()
            .map_err(|error| error.to_string())?
            .port();
        let shared = Arc::clone(&self.shared);
        if let Some(runtime) = &listeners.runtime {
            runtime.spawn(accept(listener, port, shared));
        }
        if exposed {
            listeners.exposed = Some(port);
        } else {
            listeners.loopback = Some(port);
        }
        Ok(port)
    }

    /// Points `server` at its relay address on `host`.
    fn route(&self, server: &mut UserMcpServer, host: &str, port: u16) -> Result<(), String> {
        let (sse, url, headers) = match &server.transport {
            UserMcpTransport::Http { url, headers } => (false, url, headers),
            UserMcpTransport::Sse { url, headers } => (true, url, headers),
            UserMcpTransport::Stdio { .. } => return Ok(()),
        };
        let url = Url::parse(url).map_err(|_| "MCP server URL is invalid.".to_owned())?;
        let version = self.shared.version(url.as_str());
        let key = json!([server.transport, server.timeout_ms, version]).to_string();
        let route = {
            let mut routes = lock(&self.shared.routes);
            routes.retain(|_, route| self.shared.current(route));
            match routes.values().find(|route| route.key == key) {
                Some(route) => Arc::clone(route),
                None => {
                    let mut secret = [0_u8; 32];
                    getrandom::fill(&mut secret)
                        .map_err(|_| "Cannot create an MCP relay token.".to_owned())?;
                    let route = Arc::new(Route {
                        id: Uuid::new_v4().to_string(),
                        key,
                        targets: Mutex::new(HashMap::from([("mcp".to_owned(), url.clone())])),
                        url,
                        sse,
                        headers: headers.clone(),
                        token: secret.iter().map(|byte| format!("{byte:02x}")).collect(),
                        version,
                    });
                    routes.insert(route.id.clone(), Arc::clone(&route));
                    route
                }
            }
        };
        let url = format!("http://{host}:{port}/{}/mcp", route.id);
        let headers = BTreeMap::from([(
            "Authorization".to_owned(),
            format!("Bearer {}", route.token),
        )]);
        server.transport = if sse {
            UserMcpTransport::Sse { url, headers }
        } else {
            UserMcpTransport::Http { url, headers }
        };
        Ok(())
    }
}

impl McpService {
    /// Puts each server signed in here behind the relay. A server it cannot
    /// serve, or in a distribution that cannot reach the host, is left as it was.
    pub(crate) fn relay_authorization(
        self: &Arc<Self>,
        servers: &mut [UserMcpServer],
        wsl_distro: Option<&str>,
    ) {
        let managed: Vec<&mut UserMcpServer> = servers
            .iter_mut()
            .filter(|server| match &server.transport {
                UserMcpTransport::Http { url, headers }
                | UserMcpTransport::Sse { url, headers } => {
                    !headers
                        .keys()
                        .any(|name| name.eq_ignore_ascii_case("authorization"))
                        && self.has_authorization(url)
                }
                UserMcpTransport::Stdio { .. } => false,
            })
            .collect();
        if managed.is_empty() {
            return;
        }
        let (host, exposed) = match wsl_distro {
            None => (Ipv4Addr::LOCALHOST.to_string(), false),
            Some(distro) => {
                match crate::native_supervisor::wsl::resolve_host_access(distro, None, None) {
                    Ok(access) if access.kind == "loopback" => {
                        (Ipv4Addr::LOCALHOST.to_string(), false)
                    }
                    Ok(access) if access.kind == "gateway" => match access.ip {
                        Some(ip) => (ip, true),
                        None => return,
                    },
                    _ => return,
                }
            }
        };
        let relay = &self.oauth_relay;
        relay.shared.service.get_or_init(|| Arc::downgrade(self));
        let routed = relay.port(exposed).and_then(|port| {
            managed
                .into_iter()
                .try_for_each(|server| relay.route(server, &host, port))
        });
        if let Err(error) = routed {
            eprintln!("[hostd] MCP sign-ins are passed to the agent directly: {error}");
        }
    }
}

async fn accept(listener: std::net::TcpListener, port: u16, shared: Arc<Shared>) {
    let Ok(listener) = TcpListener::from_std(listener) else {
        return;
    };
    let slots = Arc::new(Semaphore::new(MAX_CONNECTIONS));
    loop {
        let Ok(permit) = Arc::clone(&slots).acquire_owned().await else {
            return;
        };
        let Ok((stream, _)) = listener.accept().await else {
            tokio::time::sleep(Duration::from_millis(100)).await;
            continue;
        };
        let shared = Arc::clone(&shared);
        tokio::spawn(async move {
            let service = service_fn(move |request| {
                let shared = Arc::clone(&shared);
                async move {
                    Ok::<_, Infallible>(
                        forward(shared, port, request)
                            .await
                            .unwrap_or_else(empty_response),
                    )
                }
            });
            let _ = hyper::server::conn::http1::Builder::new()
                .timer(TokioTimer::new())
                .header_read_timeout(Duration::from_secs(30))
                .serve_connection(TokioIo::new(stream), service)
                .await;
            drop(permit);
        });
    }
}

fn empty_response(status: StatusCode) -> Response<RelayBody> {
    let mut response = Response::new(
        Empty::<Bytes>::new()
            .map_err(|never| match never {})
            .boxed_unsync(),
    );
    *response.status_mut() = status;
    if status == StatusCode::METHOD_NOT_ALLOWED {
        response
            .headers_mut()
            .insert(header::ALLOW, HeaderValue::from_static("GET, POST, DELETE"));
    }
    response
}

fn is_loopback_origin(origin: &str) -> bool {
    Url::parse(origin).is_ok_and(|origin| match origin.host() {
        Some(Host::Domain(domain)) => domain == "localhost",
        Some(Host::Ipv4(ip)) => ip.is_loopback(),
        Some(Host::Ipv6(ip)) => ip.is_loopback(),
        None => false,
    })
}

/// A browser page that resolves its own name to the relay is refused.
fn allowed_caller(headers: &HeaderMap, port: u16) -> bool {
    let host = headers
        .get(header::HOST)
        .and_then(|host| host.to_str().ok())
        .and_then(|host| Url::parse(&format!("http://{host}")).ok());
    let local = host.is_some_and(|host| {
        host.port_or_known_default() == Some(port)
            && match host.host() {
                Some(Host::Domain(domain)) => domain == "localhost",
                Some(Host::Ipv4(_) | Host::Ipv6(_)) => true,
                None => false,
            }
    });
    local
        && headers
            .get(header::ORIGIN)
            .is_none_or(|origin| origin.to_str().is_ok_and(is_loopback_origin))
}

fn hop_header(name: &HeaderName, connection: &[String]) -> bool {
    matches!(
        name.as_str(),
        "connection"
            | "keep-alive"
            | "proxy-authenticate"
            | "proxy-authorization"
            | "te"
            | "trailer"
            | "transfer-encoding"
            | "upgrade"
            | "host"
            | "content-length"
    ) || connection.iter().any(|listed| listed == name.as_str())
}

fn connection_listed(headers: &HeaderMap) -> Vec<String> {
    headers
        .get_all(header::CONNECTION)
        .iter()
        .filter_map(|value| value.to_str().ok())
        .flat_map(|value| value.split(','))
        .map(|name| name.trim().to_ascii_lowercase())
        .collect()
}

fn upstream_headers(
    client: &HeaderMap,
    route: &Route,
    bearer: &str,
) -> Result<HeaderMap, StatusCode> {
    let connection = connection_listed(client);
    let mut headers = HeaderMap::new();
    for (name, value) in client {
        if !hop_header(name, &connection)
            && !matches!(
                name.as_str(),
                "authorization" | "cookie" | "origin" | "x-poracode-token"
            )
        {
            headers.append(name.clone(), value.clone());
        }
    }
    headers.insert(
        header::ACCEPT_ENCODING,
        HeaderValue::from_static("identity"),
    );
    let authorization = format!("Bearer {bearer}");
    let configured = route
        .headers
        .iter()
        .map(|(name, value)| (name.as_str(), value.as_str()))
        .chain([("authorization", authorization.as_str())]);
    for (name, value) in configured {
        headers.insert(
            HeaderName::from_bytes(name.as_bytes()).map_err(|_| StatusCode::BAD_GATEWAY)?,
            HeaderValue::from_str(value).map_err(|_| StatusCode::BAD_GATEWAY)?,
        );
    }
    Ok(headers)
}

/// A new relay path for an address the server named, on the same origin only.
fn relay_path(
    route: &Route,
    target: &Url,
    endpoint: &str,
    transient: bool,
) -> Result<(String, String), ()> {
    let upstream = target.join(endpoint).map_err(|_| ())?;
    if upstream.origin() != route.url.origin()
        || !upstream.username().is_empty()
        || upstream.password().is_some()
    {
        return Err(());
    }
    let id = if transient {
        Uuid::new_v4().to_string()
    } else {
        crate::auth::sha256_hex(upstream.as_str())
    };
    let mut targets = lock(&route.targets);
    if targets.len() >= MAX_ROUTE_TARGETS && !targets.contains_key(&id) {
        return Err(());
    }
    targets.insert(id.clone(), upstream);
    Ok((format!("/{}/{id}", route.id), id))
}

async fn forward(
    shared: Arc<Shared>,
    port: u16,
    request: Request<Incoming>,
) -> Result<Response<RelayBody>, StatusCode> {
    if !allowed_caller(request.headers(), port) {
        return Err(StatusCode::FORBIDDEN);
    }
    let mut path = request.uri().path().split('/').skip(1);
    let (Some(route), Some(target), None, None) =
        (path.next(), path.next(), path.next(), request.uri().query())
    else {
        return Err(StatusCode::NOT_FOUND);
    };
    let route = lock(&shared.routes)
        .get(route)
        .cloned()
        .ok_or(StatusCode::NOT_FOUND)?;
    let target = lock(&route.targets)
        .get(target)
        .cloned()
        .ok_or(StatusCode::NOT_FOUND)?;
    let expected = format!("Bearer {}", route.token);
    let authorized = request
        .headers()
        .get(header::AUTHORIZATION)
        .is_some_and(|actual| {
            verify_slices_are_equal(actual.as_bytes(), expected.as_bytes()).is_ok()
        });
    if !authorized || !shared.current(&route) {
        return Err(StatusCode::UNAUTHORIZED);
    }
    let method = request.method().clone();
    if !matches!(method, Method::GET | Method::POST | Method::DELETE) {
        return Err(StatusCode::METHOD_NOT_ALLOWED);
    }
    let service = shared.service.get().and_then(Weak::upgrade);
    let url = route.url.as_str().to_owned();
    // Refreshing is a blocking request of its own.
    let bearer = tokio::task::spawn_blocking(move || service?.current_token(&url))
        .await
        .ok()
        .flatten();
    let Some(bearer) = bearer.filter(|_| shared.current(&route)) else {
        return Err(StatusCode::UNAUTHORIZED);
    };

    let (mut parts, body) = request.into_parts();
    parts.headers = upstream_headers(&parts.headers, &route, &bearer)?;
    let host = &target[url::Position::BeforeHost..url::Position::AfterPort];
    parts.headers.insert(
        header::HOST,
        HeaderValue::from_str(host).map_err(|_| StatusCode::BAD_GATEWAY)?,
    );
    parts.uri = target[url::Position::BeforePath..url::Position::AfterQuery]
        .parse::<Uri>()
        .map_err(|_| StatusCode::BAD_GATEWAY)?;
    let response = send(&target, Request::from_parts(parts, body)).await?;

    let (mut parts, body) = response.into_parts();
    let connection = connection_listed(&parts.headers);
    let dropped: Vec<HeaderName> = parts
        .headers
        .keys()
        .filter(|name| {
            hop_header(name, &connection)
                || matches!(
                    name.as_str(),
                    "content-encoding" | "set-cookie" | "www-authenticate"
                )
                || name.as_str().starts_with("access-control-")
        })
        .cloned()
        .collect();
    for name in dropped {
        parts.headers.remove(name);
    }
    if let Some(location) = parts.headers.get(header::LOCATION) {
        let location = location.to_str().map_err(|_| StatusCode::BAD_GATEWAY)?;
        let (path, _) =
            relay_path(&route, &target, location, false).map_err(|()| StatusCode::BAD_GATEWAY)?;
        parts.headers.insert(
            header::LOCATION,
            HeaderValue::from_str(&path).map_err(|_| StatusCode::BAD_GATEWAY)?,
        );
    }
    parts
        .headers
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    let event_stream = route.sse
        && method == Method::GET
        && parts.status.is_success()
        && parts
            .headers
            .get(header::CONTENT_TYPE)
            .and_then(|value| value.to_str().ok())
            .is_some_and(|value| value.contains("text/event-stream"));
    let body = if event_stream {
        rewrite_endpoint(body, route, target)
    } else {
        body.map_err(std::io::Error::other).boxed_unsync()
    };
    Ok(Response::from_parts(parts, body))
}

async fn send(target: &Url, request: Request<Incoming>) -> Result<Response<Incoming>, StatusCode> {
    let failed = |_| StatusCode::BAD_GATEWAY;
    let host = match target.host().ok_or(StatusCode::BAD_GATEWAY)? {
        Host::Domain(domain) => domain.to_owned(),
        Host::Ipv4(ip) => ip.to_string(),
        Host::Ipv6(ip) => ip.to_string(),
    };
    let port = target
        .port_or_known_default()
        .ok_or(StatusCode::BAD_GATEWAY)?;
    let stream = tokio::time::timeout(CONNECT_TIMEOUT, TcpStream::connect((host.as_str(), port)))
        .await
        .map_err(|_| StatusCode::GATEWAY_TIMEOUT)?
        .map_err(failed)?;
    if target.scheme() != "https" {
        return exchange(stream, request).await;
    }
    let name =
        rustls::pki_types::ServerName::try_from(host).map_err(|_| StatusCode::BAD_GATEWAY)?;
    let tls = crate::managed_supervisor::link_preview::client_tls_config()
        .map_err(|_| StatusCode::BAD_GATEWAY)?;
    let stream = tokio::time::timeout(CONNECT_TIMEOUT, tls.connect(name, stream))
        .await
        .map_err(|_| StatusCode::GATEWAY_TIMEOUT)?
        .map_err(failed)?;
    exchange(stream, request).await
}

async fn exchange(
    stream: impl AsyncRead + AsyncWrite + Unpin + Send + 'static,
    request: Request<Incoming>,
) -> Result<Response<Incoming>, StatusCode> {
    let (mut sender, connection) = hyper::client::conn::http1::handshake(TokioIo::new(stream))
        .await
        .map_err(|_| StatusCode::BAD_GATEWAY)?;
    tokio::spawn(async move {
        let _ = connection.await;
    });
    tokio::time::timeout(RESPONSE_TIMEOUT, sender.send_request(request))
        .await
        .map_err(|_| StatusCode::GATEWAY_TIMEOUT)?
        .map_err(|_| StatusCode::BAD_GATEWAY)
}

/// The end of the first event block: where its blank line starts and ends.
fn block_end(bytes: &[u8]) -> Option<(usize, usize)> {
    let line_end = |at: usize| match (bytes.get(at), bytes.get(at + 1)) {
        (Some(b'\r'), Some(b'\n')) => Some(at + 2),
        (Some(b'\r' | b'\n'), _) => Some(at + 1),
        _ => None,
    };
    (0..bytes.len()).find_map(|at| {
        let next = line_end(at)?;
        line_end(next).map(|end| (at, end))
    })
}

/// Legacy SSE names its POST address in the first `endpoint` event. Only that
/// event is rewritten; everything after it streams byte for byte.
#[derive(Default)]
struct SseEndpoint {
    pending: Vec<u8>,
    rewritten: bool,
    seen_block: bool,
}

impl SseEndpoint {
    fn push(
        &mut self,
        chunk: &[u8],
        rewrite: &mut dyn FnMut(&str) -> Result<String, ()>,
    ) -> Result<Vec<u8>, ()> {
        if self.rewritten {
            return Ok(chunk.to_vec());
        }
        self.pending.extend_from_slice(chunk);
        let mut output = Vec::new();
        while let Some((start, end)) = block_end(&self.pending) {
            let block: Vec<u8> = self.pending.drain(..end).collect();
            let text = String::from_utf8_lossy(&block[..start]);
            let text = if self.seen_block {
                &text
            } else {
                text.trim_start_matches('\u{feff}')
            };
            self.seen_block = true;
            let lines: VecDeque<&str> = text
                .split(['\r', '\n'])
                .filter(|line| !line.is_empty())
                .collect();
            let endpoint = lines.iter().any(|line| {
                line.strip_prefix("event:")
                    .is_some_and(|name| name.trim() == "endpoint")
            });
            if !endpoint {
                output.extend_from_slice(&block);
                continue;
            }
            let data: Vec<&str> = lines
                .iter()
                .filter_map(|line| line.strip_prefix("data:"))
                .map(|data| data.strip_prefix(' ').unwrap_or(data))
                .collect();
            let path = rewrite(&data.join("\n"))?;
            for line in lines.iter().filter(|line| !line.starts_with("data:")) {
                output.extend_from_slice(line.as_bytes());
                output.push(b'\n');
            }
            output.extend_from_slice(format!("data: {path}\n\n").as_bytes());
            output.append(&mut self.pending);
            self.rewritten = true;
        }
        if !self.rewritten && self.pending.len() > MAX_SSE_ENDPOINT_BYTES {
            return Err(());
        }
        Ok(output)
    }
}

/// Forgets a stream's POST address when the stream ends.
struct StreamTargets {
    route: Arc<Route>,
    target: Url,
    ids: Vec<String>,
}

impl Drop for StreamTargets {
    fn drop(&mut self) {
        let mut targets = lock(&self.route.targets);
        for id in &self.ids {
            targets.remove(id);
        }
    }
}

fn rewrite_endpoint<B>(body: B, route: Arc<Route>, target: Url) -> RelayBody
where
    B: Body<Data = Bytes, Error = hyper::Error> + Send + Unpin + 'static,
{
    let state = (
        Some(body),
        SseEndpoint::default(),
        StreamTargets {
            route,
            target,
            ids: Vec::new(),
        },
    );
    let stream = futures_util::stream::unfold(state, |(body, mut parser, mut stream)| async move {
        let mut body = body?;
        loop {
            let chunk = match body.frame().await {
                Some(Ok(frame)) => match frame.into_data() {
                    Ok(chunk) => chunk,
                    Err(_) => continue,
                },
                Some(Err(error)) => {
                    let error = std::io::Error::other(error);
                    return Some((Err(error), (None, parser, stream)));
                }
                None => {
                    let rest = std::mem::take(&mut parser.pending);
                    return (!rest.is_empty())
                        .then(|| (Ok(Frame::data(Bytes::from(rest))), (None, parser, stream)));
                }
            };
            let output = parser.push(&chunk, &mut |endpoint| {
                let (path, id) = relay_path(&stream.route, &stream.target, endpoint, true)?;
                stream.ids.push(id);
                Ok(path)
            });
            match output {
                Ok(output) if output.is_empty() => {}
                Ok(output) => {
                    return Some((
                        Ok(Frame::data(Bytes::from(output))),
                        (Some(body), parser, stream),
                    ));
                }
                Err(()) => {
                    let error = std::io::Error::other("Invalid MCP SSE endpoint event.");
                    return Some((Err(error), (None, parser, stream)));
                }
            }
        }
    });
    StreamBody::new(Box::pin(stream)).boxed_unsync()
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used)]
mod tests;
