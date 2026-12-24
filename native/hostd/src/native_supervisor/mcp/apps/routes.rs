//! One loopback route per saved server of a chat. The agent connects to the
//! route instead of the server, so the host sees every tool result and can
//! offer the app it shows, over the same upstream connection.
//!
//! A route lasts as long as a session's lease holds it. Its bearer token lives
//! only in that session's server configuration.

use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex, PoisonError, Weak};
use std::time::Duration;

use aws_lc_rs::constant_time::verify_slices_are_equal;
use poracode_mcp_relay::config::UpstreamTransportConfig;
use poracode_mcp_relay::framing::{LATEST_PROTOCOL_VERSION, SUPPORTED_PROTOCOL_VERSIONS};
use serde_json::{Value, json};
use sha2::{Digest as _, Sha256};
use uuid::Uuid;

use super::server::{LoopbackServer, Reply, Request};
use super::upstream::{Connection, transport_config};
use super::{Holders, McpAppSession, McpAppSessionStore, Upstream, client_capabilities, proxy};
use crate::native_supervisor::user_mcp::{UserMcpServer, UserMcpTransport, wrap_http_relay};

const APP_REFERENCE: &str = "com.poracode/mcp-app";
/// How long host shutdown waits for servers to end.
const SHUTDOWN_GRACE: Duration = Duration::from_secs(5);

/// Where a session's saved servers run.
#[derive(Clone, Default)]
pub(in crate::native_supervisor) struct RoutePlace {
    /// The folder a stdio server without one of its own starts in.
    pub(in crate::native_supervisor) cwd: String,
    /// Stdio servers run inside this distribution.
    pub(in crate::native_supervisor) wsl_distro: Option<String>,
}

/// How an agent takes a route.
#[derive(Clone, Default)]
pub(in crate::native_supervisor) struct RouteClient {
    /// It keeps one connection per server for all the threads of a folder, so
    /// they share the route.
    pub(in crate::native_supervisor) shared: bool,
    /// It gets the route as a stdio server running this relay.
    pub(in crate::native_supervisor) relay: Option<String>,
}

struct Route {
    id: String,
    token: String,
    key: [u8; 32],
    /// The same server process, whatever the policy on it.
    upstream_key: [u8; 32],
    server_name: String,
    transport: UpstreamTransportConfig,
    disabled_tools: Vec<String>,
    timeout: Duration,
    holders: Holders,
}

#[derive(Default)]
struct Table {
    routes: HashMap<String, Arc<Route>>,
    /// Leases that may still take routes.
    leases: HashSet<u64>,
    server: Option<LoopbackServer>,
    closed: bool,
}

/// Servers still ending. A successor starts after its predecessor has, so a
/// server that allows one instance can be started again.
#[derive(Default)]
struct Retiring {
    counts: Mutex<HashMap<[u8; 32], usize>>,
    ended: Condvar,
}

impl Retiring {
    fn begin(&self, key: [u8; 32]) {
        *lock(&self.counts).entry(key).or_default() += 1;
    }

    fn end(&self, key: [u8; 32]) {
        let mut counts = lock(&self.counts);
        if let Some(count) = counts.get_mut(&key) {
            *count -= 1;
            if *count == 0 {
                counts.remove(&key);
            }
        }
        self.ended.notify_all();
    }

    /// Waits for one server, or for all of them without a key.
    fn wait(&self, key: Option<[u8; 32]>, limit: Duration) {
        let pending = |counts: &mut HashMap<[u8; 32], usize>| match key {
            Some(key) => counts.contains_key(&key),
            None => !counts.is_empty(),
        };
        drop(
            self.ended
                .wait_timeout_while(lock(&self.counts), limit, pending),
        );
    }
}

fn lock<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

fn digest(value: &Value) -> [u8; 32] {
    Sha256::digest(value.to_string().as_bytes()).into()
}

fn new_token() -> Option<String> {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).ok()?;
    Some(bytes.iter().map(|byte| format!("{byte:02x}")).collect())
}

pub(in crate::native_supervisor) struct McpAppRoutes {
    sessions: Arc<Mutex<McpAppSessionStore>>,
    table: Mutex<Table>,
    retiring: Arc<Retiring>,
    last_lease: AtomicU64,
}

/// A session's hold on its routes. Dropping it releases them: their tokens stop
/// working, their apps lose their connection and the servers end.
pub(in crate::native_supervisor) struct AppRouteLease {
    share: AppRouteShare,
}

/// Adds to a lease without owning it, for a delegated child of the session.
#[derive(Clone)]
pub(in crate::native_supervisor) struct AppRouteShare {
    id: u64,
    thread_id: String,
    place: RoutePlace,
    client: RouteClient,
    routes: Weak<McpAppRoutes>,
}

impl AppRouteLease {
    pub(in crate::native_supervisor) fn share(&self) -> AppRouteShare {
        self.share.clone()
    }
}

impl AppRouteShare {
    /// Makes `servers` the session's routed servers, pointing each at its
    /// route. A route whose server is unchanged is kept, with its connections.
    pub(in crate::native_supervisor) fn sync(&self, servers: &mut [UserMcpServer]) {
        if let Some(routes) = self.routes.upgrade() {
            routes.attach(self, &self.client, false, servers);
        }
    }

    /// Routes a child's servers, run at `place`, under the parent's thread,
    /// where its results are shown.
    pub(in crate::native_supervisor) fn add(
        &self,
        place: RoutePlace,
        client: &RouteClient,
        servers: &mut [UserMcpServer],
    ) {
        if let Some(routes) = self.routes.upgrade() {
            let child = Self {
                place,
                ..self.clone()
            };
            routes.attach(&child, client, true, servers);
        }
    }
}

impl Drop for AppRouteLease {
    fn drop(&mut self) {
        if let Some(routes) = self.share.routes.upgrade() {
            routes.release(self.share.id);
        }
    }
}

impl McpAppRoutes {
    pub(in crate::native_supervisor::mcp) fn new(
        sessions: Arc<Mutex<McpAppSessionStore>>,
    ) -> Arc<Self> {
        Arc::new(Self {
            sessions,
            table: Mutex::new(Table::default()),
            retiring: Arc::default(),
            last_lease: AtomicU64::new(0),
        })
    }

    pub(in crate::native_supervisor) fn lease(
        self: &Arc<Self>,
        thread_id: &str,
        place: RoutePlace,
        client: RouteClient,
    ) -> AppRouteLease {
        let id = self.last_lease.fetch_add(1, Ordering::Relaxed) + 1;
        lock(&self.table).leases.insert(id);
        AppRouteLease {
            share: AppRouteShare {
                id,
                thread_id: thread_id.to_owned(),
                place,
                client,
                routes: Arc::downgrade(self),
            },
        }
    }

    /// A server that cannot be routed keeps the transport it came with.
    fn attach(
        self: &Arc<Self>,
        holder: &AppRouteShare,
        client: &RouteClient,
        child: bool,
        servers: &mut [UserMcpServer],
    ) {
        let released = {
            let mut table = lock(&self.table);
            if table.closed || !table.leases.contains(&holder.id) {
                return;
            }
            if table.server.is_none() && !servers.is_empty() {
                let routes = Arc::downgrade(self);
                match LoopbackServer::start(Arc::new(move |request| {
                    routes
                        .upgrade()
                        .map_or_else(|| Reply::status(404), |routes| routes.handle(request))
                })) {
                    Ok(server) => table.server = Some(server),
                    Err(error) => {
                        eprintln!("[hostd] MCP App routes are unavailable: {error}");
                        return;
                    }
                }
            }
            let port = table.server.as_ref().map_or(0, |server| server.port);
            let mut wanted = HashSet::new();
            for server in servers {
                let Some(route) = route_for(&mut table, holder, client, server) else {
                    continue;
                };
                lock(&route.holders).insert((holder.id, child), holder.thread_id.clone());
                server.transport = UserMcpTransport::Http {
                    url: format!("http://127.0.0.1:{port}/{}/mcp", route.id),
                    headers: [(
                        "Authorization".to_owned(),
                        format!("Bearer {}", route.token),
                    )]
                    .into(),
                };
                if let Some(relay) = &client.relay {
                    wrap_http_relay(server, relay);
                }
                wanted.insert(route.id.clone());
            }
            if !child {
                for route in table.routes.values() {
                    if !wanted.contains(&route.id) {
                        lock(&route.holders).remove(&(holder.id, false));
                    }
                }
            }
            take_unheld(&mut table)
        };
        self.retire(released);
    }

    fn release(&self, lease: u64) {
        let released = {
            let mut table = lock(&self.table);
            table.leases.remove(&lease);
            for route in table.routes.values() {
                lock(&route.holders).retain(|(id, _), _| *id != lease);
            }
            take_unheld(&mut table)
        };
        self.retire(released);
    }

    fn retire(&self, routes: Vec<Arc<Route>>) {
        for route in routes {
            let ids: Vec<String> = lock(&self.sessions)
                .sessions
                .values()
                .filter(|session| session.route_id == route.id)
                .map(|session| session.session_id.clone())
                .collect();
            for id in ids {
                self.end_session(&id, route.upstream_key);
            }
        }
    }

    /// Forgets the session at once and ends its server in the background.
    fn end_session(&self, session_id: &str, upstream_key: [u8; 32]) {
        let Some(session) = lock(&self.sessions).sessions.remove(session_id) else {
            return;
        };
        for request in session.requests.values().chain(session.calls.values()) {
            request.store(true, Ordering::Release);
        }
        self.retiring.begin(upstream_key);
        let retiring = Arc::clone(&self.retiring);
        std::thread::spawn(move || {
            if let Some(connection) = &session.upstream.connection {
                connection.close();
            }
            drop(session);
            retiring.end(upstream_key);
        });
    }

    pub(in crate::native_supervisor::mcp) fn shutdown(&self) {
        let (released, server) = {
            let mut table = lock(&self.table);
            table.closed = true;
            table.leases.clear();
            let released: Vec<_> = table.routes.drain().map(|(_, route)| route).collect();
            (released, table.server.take())
        };
        drop(server);
        self.retire(released);
        self.retiring.wait(None, SHUTDOWN_GRACE);
    }

    fn handle(&self, request: &Request) -> Reply {
        let (port, route) = {
            let table = lock(&self.table);
            let port = table.server.as_ref().map_or(0, |server| server.port);
            let route = request
                .target
                .strip_prefix('/')
                .and_then(|rest| rest.strip_suffix("/mcp"))
                .and_then(|id| table.routes.get(id))
                .cloned();
            (port, route)
        };
        if !from_loopback(request, port) {
            return Reply::status(403);
        }
        let Some(route) = route else {
            return Reply::status(404);
        };
        let authorized = request
            .header("authorization")
            .and_then(|value| value.strip_prefix("Bearer "))
            .is_some_and(|token| {
                verify_slices_are_equal(route.token.as_bytes(), token.as_bytes()).is_ok()
            });
        if !authorized {
            return Reply::status(401);
        }
        let session_id = request.header("mcp-session-id");
        let owned = |id: &str| {
            lock(&self.sessions)
                .sessions
                .get(id)
                .is_some_and(|session| session.route_id == route.id)
        };
        if session_id.is_some_and(|id| !owned(id)) {
            return Reply::status(404);
        }
        match (request.method.as_str(), session_id) {
            ("POST", _) => {}
            ("DELETE", Some(id)) => {
                self.end_session(id, route.upstream_key);
                return Reply::status(200);
            }
            _ => return Reply::status(405),
        }
        let Ok(message) = serde_json::from_slice::<Value>(&request.body) else {
            return Reply::status(400);
        };
        if !message.is_object() {
            return Reply::status(400);
        }
        let method = message["method"].as_str();
        let id = message.get("id").filter(|id| !id.is_null());
        match (session_id, method, id) {
            (None, Some("initialize"), Some(id)) => self.open(&route, id, &message["params"]),
            (None, ..) => Reply::status(400),
            (Some(session), Some(method), Some(id)) => {
                self.answer(&route, session, method, id, &message["params"])
            }
            (Some(session), Some("notifications/cancelled"), None) => {
                let call = message["params"]["requestId"].to_string();
                if let Some(cancelled) = lock(&self.sessions)
                    .sessions
                    .get(session)
                    .and_then(|session| session.calls.get(&call))
                {
                    cancelled.store(true, Ordering::Release);
                }
                Reply::status(202)
            }
            _ => Reply::status(202),
        }
    }

    /// A new connection of the agent, with its own connection to the server.
    fn open(&self, route: &Route, id: &Value, params: &Value) -> Reply {
        self.retiring.wait(Some(route.upstream_key), route.timeout);
        let connection = Connection::open(&route.transport, &client_capabilities(), route.timeout);
        let session_id = Uuid::new_v4().to_string();
        let session = McpAppSession::new(
            session_id.clone(),
            route.id.clone(),
            route.server_name.clone(),
            Arc::clone(&route.holders),
            Upstream {
                connection,
                disabled_tools: route.disabled_tools.clone(),
                timeout: route.timeout,
            },
        );
        {
            // Under the table lock, so a route released meanwhile takes none.
            let table = lock(&self.table);
            if !table.routes.contains_key(&route.id) {
                return Reply::status(404);
            }
            lock(&self.sessions)
                .sessions
                .insert(session_id.clone(), session);
        }
        let version = params["protocolVersion"]
            .as_str()
            .filter(|version| SUPPORTED_PROTOCOL_VERSIONS.contains(version))
            .unwrap_or(LATEST_PROTOCOL_VERSION);
        let mut reply = result_reply(
            id,
            json!({
                "protocolVersion": version,
                "capabilities": { "tools": {} },
                "serverInfo": { "name": route.server_name, "version": "1.0.0" },
            }),
        );
        reply.session = Some(session_id);
        reply
    }

    fn answer(
        &self,
        route: &Route,
        session_id: &str,
        method: &str,
        id: &Value,
        params: &Value,
    ) -> Reply {
        match method {
            "ping" => return result_reply(id, json!({})),
            "tools/list" | "tools/call" => {}
            _ => {
                return json_reply(&json!({ "jsonrpc": "2.0", "id": id,
                    "error": { "code": -32601, "message": "Method not found" } }));
            }
        }
        let cancelled = Arc::new(AtomicBool::new(false));
        let call = id.to_string();
        let upstream = {
            let mut store = lock(&self.sessions);
            let Some(session) = store.sessions.get_mut(session_id) else {
                return Reply::status(404);
            };
            session.calls.insert(call.clone(), Arc::clone(&cancelled));
            Arc::clone(&session.upstream)
        };
        // The store stays unlocked, so calls run side by side and can be cancelled.
        let (mut result, app) = if method == "tools/list" {
            (
                proxy::list_tools(&upstream, &route.server_name, &cancelled),
                None,
            )
        } else {
            proxy::call_tool(&upstream, &route.server_name, params, &cancelled)
        };
        if let Some(session) = lock(&self.sessions).sessions.get_mut(session_id) {
            session.calls.remove(&call);
            if let Some((tool, uri)) = app {
                if !result["_meta"].is_object() {
                    result["_meta"] = json!({});
                }
                result["_meta"][APP_REFERENCE] = json!({
                    "version": 1,
                    "sessionId": session_id,
                    "toolName": tool,
                    "resourceUri": uri,
                });
                session.apps.insert(tool, uri);
            }
        }
        result_reply(id, result)
    }
}

fn json_reply(message: &Value) -> Reply {
    Reply {
        status: 200,
        session: None,
        body: message.to_string().into_bytes(),
    }
}

fn result_reply(id: &Value, result: Value) -> Reply {
    json_reply(&json!({ "jsonrpc": "2.0", "id": id, "result": result }))
}

/// Refuses a browser page reaching the listener, by rebinding or otherwise.
fn from_loopback(request: &Request, port: u16) -> bool {
    let host = request.header("host").is_some_and(|host| {
        host == format!("127.0.0.1:{port}") || host == format!("localhost:{port}")
    });
    let origin = request.header("origin").is_none_or(|origin| {
        url::Url::parse(origin).is_ok_and(|origin| {
            matches!(origin.host_str(), Some("127.0.0.1" | "localhost" | "[::1]"))
        })
    });
    host && origin
}

fn take_unheld(table: &mut Table) -> Vec<Arc<Route>> {
    let unheld: Vec<String> = table
        .routes
        .values()
        .filter(|route| lock(&route.holders).is_empty())
        .map(|route| route.id.clone())
        .collect();
    unheld
        .iter()
        .filter_map(|id| table.routes.remove(id))
        .collect()
}

/// The route for this server as this holder takes it, new unless it has one.
fn route_for(
    table: &mut Table,
    holder: &AppRouteShare,
    client: &RouteClient,
    server: &UserMcpServer,
) -> Option<Arc<Route>> {
    let place = &holder.place;
    let owner = (!client.shared).then_some(holder.id);
    let key = digest(&json!([
        place.wsl_distro,
        place.cwd,
        server.name,
        server.transport,
        server.disabled_tools,
        server.timeout_ms,
        owner,
    ]));
    if let Some(route) = table.routes.values().find(|route| route.key == key) {
        return Some(Arc::clone(route));
    }
    let mut transport = server.transport.clone();
    if let Some(distro) = &place.wsl_distro {
        if matches!(transport, UserMcpTransport::Stdio { .. }) {
            transport =
                crate::native_supervisor::wsl_mcp::stdio_in_distro(distro, &transport, &place.cwd)?;
        }
    } else if let UserMcpTransport::Stdio { cwd, .. } = &mut transport
        && cwd.is_none()
        && !place.cwd.is_empty()
    {
        *cwd = Some(place.cwd.clone());
    }
    let route = Arc::new(Route {
        id: Uuid::new_v4().to_string(),
        token: new_token()?,
        key,
        upstream_key: digest(&json!([place.wsl_distro, place.cwd, server.transport])),
        server_name: server.name.clone(),
        transport: transport_config(&server.name, &transport)?,
        disabled_tools: server.disabled_tools.clone(),
        timeout: Duration::from_millis(server.timeout_ms),
        holders: Holders::default(),
    });
    table.routes.insert(route.id.clone(), Arc::clone(&route));
    Some(route)
}
