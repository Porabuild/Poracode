//! Routes against fake stdio, Streamable HTTP and legacy SSE servers.

use std::collections::BTreeMap;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use serde_json::{Value, json};
use uuid::Uuid;

use super::{AppRouteLease, McpAppRoutes, McpAppSessionStore, RouteClient, RoutePlace};
use crate::db::EmbeddedDb;
use crate::events::EventBus;
use crate::native_supervisor::mcp::McpService;
use crate::native_supervisor::user_mcp::{UserMcpServer, UserMcpTransport};

const MIME: &str = "text/html;profile=mcp-app";
const SECRET: &str = "upstream-fixture-secret";

/// The fake servers' answer, the same on every transport.
const STDIO_SERVER: &str = r#"
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined || method === undefined) return;
  if (process.env.FIXTURE_TOKEN !== "upstream-fixture-secret") process.exit(1);
  const mime = "text/html;profile=mcp-app";
  const results = {
    initialize: { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "fake" } },
    "tools/list": { tools: [
      { name: "widget", _meta: { ui: { resourceUri: "ui://demo/widget" } } },
      { name: "refresh", _meta: { ui: { visibility: ["app"] } } },
      { name: "model_only", _meta: { ui: { visibility: ["model"] } } },
      { name: "blocked" },
    ] },
    "resources/read": { contents: [{ uri: "ui://demo/widget", mimeType: mime, text: "<h1>Hi</h1>" }] },
    "resources/list": { resources: [] },
    "tools/call": { content: [{ type: "text", text: "ran " + params?.name }] },
  };
  console.log(JSON.stringify({ jsonrpc: "2.0", id, result: results[method] }));
});
"#;

fn fake_reply(message: &Value) -> Option<Value> {
    let id = message.get("id")?;
    let result = match message["method"].as_str()? {
        "initialize" => json!({ "protocolVersion": "2025-06-18", "capabilities": {},
            "serverInfo": { "name": "fake" } }),
        "tools/list" => json!({ "tools": [
            { "name": "widget", "_meta": { "ui": { "resourceUri": "ui://demo/widget" } } },
            { "name": "refresh", "_meta": { "ui": { "visibility": ["app"] } } },
            { "name": "model_only", "_meta": { "ui": { "visibility": ["model"] } } },
            { "name": "blocked" },
        ] }),
        "resources/read" => json!({ "contents": [
            { "uri": "ui://demo/widget", "mimeType": MIME, "text": "<h1>Hi</h1>" },
        ] }),
        "resources/list" => json!({ "resources": [] }),
        "tools/call" => json!({ "content": [
            { "type": "text", "text": format!("ran {}", message["params"]["name"].as_str()?) },
        ] }),
        _ => return None,
    };
    Some(json!({ "jsonrpc": "2.0", "id": id, "result": result }))
}

/// The request line, whether the secret header came with it, and the body.
fn read_http(stream: &TcpStream) -> Option<(String, bool, Vec<u8>)> {
    let mut reader = BufReader::new(stream);
    let mut request = String::new();
    reader.read_line(&mut request).ok()?;
    let (mut length, mut authorized) = (0, false);
    loop {
        let mut line = String::new();
        reader.read_line(&mut line).ok()?;
        if line.trim().is_empty() {
            break;
        }
        let (name, value) = line.split_once(':')?;
        if name.eq_ignore_ascii_case("content-length") {
            length = value.trim().parse().ok()?;
        }
        if name.eq_ignore_ascii_case("authorization") {
            authorized = value.trim() == format!("Bearer {SECRET}");
        }
    }
    let mut body = vec![0; length];
    reader.read_exact(&mut body).ok()?;
    Some((request, authorized, body))
}

fn respond(mut stream: &TcpStream, status: &str, body: &str) {
    let _ = write!(
        stream,
        "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nmcp-session-id: fake\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
}

fn http_upstream() -> String {
    let listener = TcpListener::bind("127.0.0.1:0").expect("listener");
    let url = format!("http://{}/mcp", listener.local_addr().expect("address"));
    std::thread::spawn(move || {
        for stream in listener.incoming().flatten() {
            let Some((_, authorized, body)) = read_http(&stream) else {
                continue;
            };
            let message = serde_json::from_slice::<Value>(&body).unwrap_or_default();
            match fake_reply(&message) {
                _ if !authorized => respond(&stream, "401 Unauthorized", ""),
                Some(reply) => respond(&stream, "200 OK", &reply.to_string()),
                None => respond(&stream, "202 Accepted", ""),
            }
        }
    });
    url
}

fn sse_upstream() -> String {
    let listener = TcpListener::bind("127.0.0.1:0").expect("listener");
    let url = format!("http://{}/sse", listener.local_addr().expect("address"));
    let events: Arc<Mutex<Option<TcpStream>>> = Arc::default();
    std::thread::spawn(move || {
        for mut stream in listener.incoming().flatten() {
            let Some((request, authorized, body)) = read_http(&stream) else {
                continue;
            };
            if !authorized {
                respond(&stream, "401 Unauthorized", "");
            } else if request.starts_with("GET") {
                let _ = write!(
                    stream,
                    "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\n\r\nevent: endpoint\ndata: /messages\n\n"
                );
                *events.lock().expect("events") = Some(stream);
            } else {
                respond(&stream, "202 Accepted", "");
                let message = serde_json::from_slice::<Value>(&body).unwrap_or_default();
                if let Some(reply) = fake_reply(&message)
                    && let Some(events) = events.lock().expect("events").as_mut()
                {
                    let _ = write!(events, "event: message\ndata: {reply}\n\n");
                }
            }
        }
    });
    url
}

fn server(name: &str, transport: UserMcpTransport) -> UserMcpServer {
    UserMcpServer {
        id: name.to_owned(),
        name: name.to_owned(),
        timeout_ms: 20_000,
        disabled_tools: vec!["blocked".to_owned()],
        approval_mode: None,
        transport,
    }
}

fn stdio(name: &str) -> UserMcpServer {
    server(
        name,
        UserMcpTransport::Stdio {
            command: "node".to_owned(),
            args: vec!["-e".to_owned(), STDIO_SERVER.to_owned()],
            env: BTreeMap::from([("FIXTURE_TOKEN".to_owned(), SECRET.to_owned())]),
            cwd: None,
        },
    )
}

fn secret_headers() -> BTreeMap<String, String> {
    BTreeMap::from([("Authorization".to_owned(), format!("Bearer {SECRET}"))])
}

/// What an agent's MCP client keeps of a route.
struct Agent {
    url: String,
    authorization: String,
    session: Option<String>,
    last_id: u64,
}

fn http() -> ureq::Agent {
    ureq::Agent::config_builder()
        .proxy(None)
        .http_status_as_error(false)
        .timeout_global(Some(Duration::from_secs(30)))
        .build()
        .into()
}

impl Agent {
    fn of(server: &UserMcpServer) -> Self {
        let UserMcpTransport::Http { url, headers } = &server.transport else {
            panic!("the server is not routed");
        };
        Self {
            url: url.clone(),
            authorization: headers["Authorization"].clone(),
            session: None,
            last_id: 0,
        }
    }

    /// The status, the session header and the body of one POST.
    fn post(&self, headers: &[(&str, &str)], message: &Value) -> (u16, Option<String>, String) {
        let mut request = http().post(&self.url);
        if !headers.iter().any(|(name, _)| *name == "Authorization") {
            request = request.header("Authorization", &self.authorization);
        }
        if let Some(session) = &self.session {
            request = request.header("mcp-session-id", session);
        }
        for (name, value) in headers {
            request = request.header(*name, *value);
        }
        let mut response = request.send(message.to_string()).expect("route answers");
        let session = response
            .headers()
            .get("mcp-session-id")
            .and_then(|value| value.to_str().ok())
            .map(str::to_owned);
        let status = response.status().as_u16();
        let body = response.body_mut().read_to_string().expect("body");
        (status, session, body)
    }

    fn call(&mut self, method: &str, params: Value) -> Value {
        self.last_id += 1;
        let message =
            json!({ "jsonrpc": "2.0", "id": self.last_id, "method": method, "params": params });
        let (status, session, body) = self.post(&[], &message);
        assert_eq!(status, 200, "{method}");
        assert!(!body.contains(SECRET), "{method} leaked an upstream secret");
        self.session = self.session.take().or(session);
        serde_json::from_str::<Value>(&body).expect("JSON")["result"].take()
    }

    fn connect(server: &UserMcpServer) -> Self {
        let mut agent = Self::of(server);
        let initialized = agent.call("initialize", json!({ "protocolVersion": "2025-06-18" }));
        assert_eq!(initialized["capabilities"], json!({ "tools": {} }));
        assert_eq!(initialized["serverInfo"]["name"], server.name);
        agent
    }

    fn tool(&mut self, name: &str) -> Value {
        self.call("tools/call", json!({ "name": name, "arguments": {} }))
    }

    fn tool_names(&mut self) -> Vec<String> {
        self.call("tools/list", json!({}))["tools"]
            .as_array()
            .expect("tools")
            .iter()
            .filter_map(|tool| tool["name"].as_str().map(str::to_owned))
            .collect()
    }
}

fn service() -> (tempfile::TempDir, McpService) {
    let dir = tempfile::tempdir().expect("tempdir");
    let db = Arc::new(EmbeddedDb::open(&dir.path().join("state.sqlite")).expect("db"));
    let service = McpService::new(dir.path().to_path_buf(), db, Arc::new(EventBus::new()));
    (dir, service)
}

fn routed(
    routes: &Arc<McpAppRoutes>,
    thread: &str,
    client: RouteClient,
    servers: &mut [UserMcpServer],
) -> AppRouteLease {
    let lease = routes.lease(thread, RoutePlace::default(), client);
    lease.share().sync(servers);
    lease
}

fn control(
    service: &McpService,
    thread: &str,
    app: &Value,
    action: Value,
) -> Result<Value, String> {
    service.dispatch(
        "controlMcpApp",
        &json!({ "threadId": thread, "requestId": Uuid::new_v4().to_string(),
            "app": app, "action": action }),
    )
}

fn assert_app_flow(service: &McpService, mut upstream: UserMcpServer) {
    let routes = service.app_routes();
    let servers = std::slice::from_mut(&mut upstream);
    let lease = routed(routes, "thread-1", RouteClient::default(), servers);
    let mut agent = Agent::connect(&upstream);

    // Model-visible tools only, without the disabled one.
    assert_eq!(agent.tool_names(), ["widget", "model_only"]);
    for (name, refusal) in [
        ("blocked", "Tool disabled by Poracode: blocked"),
        ("refresh", "Tool is not visible to the model: refresh"),
    ] {
        let refused = agent.tool(name);
        assert_eq!(refused["isError"], true);
        assert_eq!(refused["content"][0]["text"], refusal);
    }
    assert!(agent.tool("model_only")["_meta"].is_null());

    let shown = agent.tool("widget");
    assert_eq!(shown["content"][0]["text"], "ran widget");
    assert_eq!(shown["content"][1]["resource"]["text"], "<h1>Hi</h1>");
    let app = shown["_meta"]["com.poracode/mcp-app"].clone();
    assert_eq!(app["sessionId"], agent.session.as_deref().expect("session"));
    assert_eq!(app["toolName"], "widget");
    assert_eq!(app["resourceUri"], "ui://demo/widget");

    // The card acts on the connection that produced it.
    let called = control(
        service,
        "thread-1",
        &app,
        json!({ "type": "callTool", "name": "refresh" }),
    )
    .expect("app call");
    assert_eq!(called["result"]["content"][0]["text"], "ran refresh");
    for name in ["model_only", "blocked"] {
        let action = json!({ "type": "callTool", "name": name });
        assert!(
            control(service, "thread-1", &app, action).is_err(),
            "{name}"
        );
    }
    assert!(control(service, "thread-2", &app, json!({ "type": "listTools" })).is_err());

    assert_eq!(service.app_model_context("thread-1"), None);
    for state in ["BUILDING", "READY"] {
        let action =
            json!({ "type": "updateModelContext", "structuredContent": { "state": state } });
        control(service, "thread-1", &app, action).expect("context");
    }
    let context = service.app_model_context("thread-1").expect("context");
    assert!(context.contains("untrusted server-provided data"));
    assert!(context.contains("READY") && !context.contains("BUILDING"));
    assert_eq!(service.app_model_context("thread-2"), None);

    drop(lease);
    assert!(control(service, "thread-1", &app, json!({ "type": "listTools" })).is_err());
    assert_eq!(service.app_model_context("thread-1"), None);
    assert_eq!(service.active_app_session_count(), 0);
    let ping = json!({ "jsonrpc": "2.0", "id": 9, "method": "ping" });
    assert_eq!(agent.post(&[], &ping).0, 404);
}

#[test]
fn a_stdio_server_shows_its_app_through_a_route() {
    let (_dir, service) = service();
    assert_app_flow(&service, stdio("stdio"));
}

#[test]
fn an_http_server_shows_its_app_through_a_route() {
    let (_dir, service) = service();
    let transport = UserMcpTransport::Http {
        url: http_upstream(),
        headers: secret_headers(),
    };
    assert_app_flow(&service, server("http", transport));
}

#[test]
fn an_sse_server_shows_its_app_through_a_route() {
    let (_dir, service) = service();
    let transport = UserMcpTransport::Sse {
        url: sse_upstream(),
        headers: secret_headers(),
    };
    assert_app_flow(&service, server("sse", transport));
}

#[test]
fn a_route_answers_only_its_own_token_from_this_machine() {
    let (_dir, service) = service();
    let mut servers = [stdio("one"), stdio("two")];
    let _lease = routed(
        service.app_routes(),
        "thread-1",
        RouteClient::default(),
        &mut servers,
    );
    let one = Agent::of(&servers[0]);
    let two = Agent::of(&servers[1]);
    assert!(one.url.starts_with("http://127.0.0.1:"));
    assert_ne!(one.authorization, two.authorization);

    let initialize = json!({ "jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {} });
    for refused in ["", "Bearer nope", two.authorization.as_str()] {
        assert_eq!(one.post(&[("Authorization", refused)], &initialize).0, 401);
    }
    for header in [
        ("Origin", "https://untrusted.test"),
        ("Host", "rebound.test"),
    ] {
        assert_eq!(one.post(&[header], &initialize).0, 403, "{}", header.0);
    }
    let listing = json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/list" });
    assert_eq!(one.post(&[], &listing).0, 400, "no session yet");
    assert_eq!(one.post(&[("mcp-session-id", "forged")], &listing).0, 404);
    let status = http()
        .get(&one.url)
        .header("Authorization", &one.authorization)
        .call()
        .expect("answers")
        .status();
    assert_eq!(status.as_u16(), 405);
    let unknown = Agent {
        url: format!("{}x", one.url),
        authorization: one.authorization.clone(),
        session: None,
        last_id: 0,
    };
    assert_eq!(unknown.post(&[], &initialize).0, 404);
}

#[test]
fn a_refresh_keeps_unchanged_routes_and_a_new_session_gets_new_ones() {
    let routes = McpAppRoutes::new(Arc::<Mutex<McpAppSessionStore>>::default());
    let mut launched = [stdio("kept"), stdio("removed")];
    let lease = routed(&routes, "t", RouteClient::default(), &mut launched);
    let kept = Agent::of(&launched[0]);
    let removed = Agent::of(&launched[1]);
    let initialize = json!({ "jsonrpc": "2.0", "id": 1, "method": "ping" });
    let gone = |agent: &Agent| agent.post(&[], &initialize).0 == 404;

    let mut child = [stdio("child")];
    lease
        .share()
        .add(RoutePlace::default(), &RouteClient::default(), &mut child);
    let child = Agent::of(&child[0]);

    let mut refreshed = [stdio("kept")];
    lease.share().sync(&mut refreshed);
    assert_eq!(Agent::of(&refreshed[0]).url, kept.url);
    assert_eq!(Agent::of(&refreshed[0]).authorization, kept.authorization);
    assert!(gone(&removed));
    assert!(!gone(&kept) && !gone(&child), "a child's route stays");

    // The replacement is routed before the earlier session is given up.
    let mut replaced = [stdio("kept")];
    let next = routed(&routes, "t", RouteClient::default(), &mut replaced);
    let replacement = Agent::of(&replaced[0]);
    assert_ne!(replacement.url, kept.url);
    assert_ne!(replacement.authorization, kept.authorization);
    drop(lease);
    assert!(gone(&kept) && gone(&child) && !gone(&replacement));

    let share = next.share();
    drop(next);
    assert!(gone(&replacement));
    let mut late = [stdio("late")];
    share.sync(&mut late);
    assert!(
        matches!(late[0].transport, UserMcpTransport::Stdio { .. }),
        "a released lease takes no routes"
    );
}

#[test]
fn threads_of_an_agent_that_shares_connections_share_a_route() {
    let routes = McpAppRoutes::new(Arc::<Mutex<McpAppSessionStore>>::default());
    let shared = RouteClient {
        shared: true,
        relay: None,
    };
    let (mut one, mut two) = ([stdio("s")], [stdio("s")]);
    let first = routed(&routes, "a", shared.clone(), &mut one);
    let second = routed(&routes, "b", shared, &mut two);
    let agent = Agent::of(&one[0]);
    assert_eq!(Agent::of(&two[0]).url, agent.url);
    assert_eq!(Agent::of(&two[0]).authorization, agent.authorization);

    let ping = json!({ "jsonrpc": "2.0", "id": 1, "method": "ping" });
    drop(first);
    assert_ne!(agent.post(&[], &ping).0, 404);
    drop(second);
    assert_eq!(agent.post(&[], &ping).0, 404);
}

#[test]
fn an_agent_with_its_own_connections_gets_the_route_as_a_relay() {
    let routes = McpAppRoutes::new(Arc::<Mutex<McpAppSessionStore>>::default());
    let client = RouteClient {
        shared: false,
        relay: Some("/trusted/relay".to_owned()),
    };
    let mut servers = [stdio("s")];
    let _lease = routed(&routes, "t", client, &mut servers);
    assert!(servers[0].disabled_tools.is_empty());
    let UserMcpTransport::Stdio {
        command,
        args,
        env,
        cwd: None,
    } = &servers[0].transport
    else {
        panic!("not relayed");
    };
    assert_eq!(command, "/trusted/relay");
    assert!(args.is_empty(), "the token is never on a command line");
    let config = poracode_mcp_relay::config::parse_relay_config(
        env.get("PORACODE_MCP_HTTP_RELAY_CONFIG")
            .map(String::as_str),
    )
    .expect("the relay reads it");
    assert!(config.url.starts_with("http://127.0.0.1:"));
    assert!(config.disabled_tools.contains("blocked"));
    let decoded = URL_SAFE_NO_PAD
        .decode(&env["PORACODE_MCP_HTTP_RELAY_CONFIG"])
        .expect("base64");
    assert!(!String::from_utf8_lossy(&decoded).contains(SECRET));
}

#[test]
fn a_server_that_cannot_start_is_reported_to_the_model() {
    let routes = McpAppRoutes::new(Arc::<Mutex<McpAppSessionStore>>::default());
    let mut servers = [server(
        "absent",
        UserMcpTransport::Stdio {
            command: "poracode-no-such-mcp-server".to_owned(),
            args: Vec::new(),
            env: BTreeMap::new(),
            cwd: None,
        },
    )];
    let _lease = routed(&routes, "t", RouteClient::default(), &mut servers);
    let mut agent = Agent::connect(&servers[0]);
    assert_eq!(agent.tool_names(), ["poracode_mcp_unavailable"]);
    let refused = agent.tool("poracode_mcp_unavailable");
    assert_eq!(refused["isError"], true);
    assert!(
        refused["content"][0]["text"]
            .as_str()
            .is_some_and(|text| text.starts_with("MCP server \"absent\" could not connect."))
    );
}

#[test]
fn host_shutdown_ends_the_listener_and_every_session() {
    let (_dir, service) = service();
    let mut servers = [stdio("s")];
    let _lease = routed(
        service.app_routes(),
        "t",
        RouteClient::default(),
        &mut servers,
    );
    let agent = Agent::connect(&servers[0]);
    assert_eq!(service.active_app_session_count(), 1);
    service.clean_shutdown();
    assert_eq!(service.active_app_session_count(), 0);
    assert!(
        http()
            .post(&agent.url)
            .header("Authorization", &agent.authorization)
            .send("{}")
            .is_err()
    );
}
