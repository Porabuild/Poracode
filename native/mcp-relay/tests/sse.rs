//! End-to-end tests for the legacy MCP SSE upstream (`type: "sse"`) and
//! native `https:` acceptance in `poracode-mcp-relay`. The fixture is a
//! std-only mock server: `GET /sse` holds an event stream that announces
//! `/messages?sessionId=...`, and every `POST` is answered with a 202 plus a
//! `message` event pushed onto that stream (or inline when configured).

#![allow(clippy::unwrap_used, clippy::expect_used)]

mod common;

use base64::Engine;
use common::*;
use serde_json::{Value, json};
use std::io::Write;
use std::net::TcpStream;
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;

const TIMEOUT: Duration = Duration::from_secs(5);

fn encode_json(value: &Value) -> String {
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(value.to_string().as_bytes())
}

fn recv_json(proc: &RelayProcess) -> Value {
    let line = proc.recv(TIMEOUT).expect("expected stdout line");
    serde_json::from_str(&line).expect("expected json line")
}

fn send(proc: &mut RelayProcess, message: &Value) {
    proc.send(&message.to_string());
}

#[derive(Default)]
struct FixtureState {
    tools: Vec<Value>,
    tools_after_change: Vec<Value>,
    changed_sent: bool,
    ping_sent: bool,
    push_changed_after_list: bool,
    push_ping_after_list: bool,
    inline_post_responses: bool,
    call_error: bool,
    received_replies: Vec<Value>,
    notifications: Vec<Value>,
    call_count: usize,
}

struct Fixture {
    server: MockServer,
    state: Arc<Mutex<FixtureState>>,
}

fn push_event(writer: &Arc<Mutex<Option<TcpStream>>>, value: &Value) {
    let mut guard = writer.lock().unwrap();
    if let Some(stream) = guard.as_mut() {
        let frame = format!("event: message\ndata: {value}\n\n");
        let _ = stream.write_all(frame.as_bytes());
        let _ = stream.flush();
    }
}

fn upstream_result(method: &str, body: &Value, state: &FixtureState) -> Value {
    match method {
        "initialize" => json!({
            "protocolVersion": "2025-11-25",
            "capabilities": { "tools": { "listChanged": true }, "resources": {} },
            "serverInfo": { "name": "sse-upstream", "version": "1.0.0" }
        }),
        "tools/list" => json!({ "tools": state.tools }),
        "tools/call" => {
            if state.call_error {
                return json!({ "error": { "code": -32000, "message": "upstream exploded" } });
            }
            json!({
                "content": [{ "type": "text", "text": format!("ran:{}", body["params"]["name"].as_str().unwrap_or("")) }]
            })
        }
        "resources/list" => json!({
            "resources": [{ "uri": "file:///keep", "name": "keep", "pattern": "[" }]
        }),
        _ => json!({}),
    }
}

fn start_fixture(state: FixtureState) -> Fixture {
    let state = Arc::new(Mutex::new(state));
    let sse_writer: Arc<Mutex<Option<TcpStream>>> = Arc::new(Mutex::new(None));
    let handler_state = Arc::clone(&state);
    let handler_writer = Arc::clone(&sse_writer);
    let server = MockServer::start(Arc::new(move |req, mut stream| {
        if req.method == "GET" {
            // Hold the event stream open and announce the POST endpoint.
            let _ = stream.write_all(
                b"HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\nconnection: keep-alive\r\n\r\n",
            );
            let _ = stream.write_all(b"event: endpoint\ndata: /messages?sessionId=sse-test-1\n\n");
            let _ = stream.flush();
            *handler_writer.lock().unwrap() = stream.try_clone().ok();
            loop {
                thread::park();
            }
        }
        if req.method == "DELETE" {
            respond(&mut stream, 200, &[], "");
            return;
        }
        let body = req.json_body();
        let mut state = handler_state.lock().unwrap();
        let Some(id) = body.get("id").cloned() else {
            state.notifications.push(body.clone());
            respond(&mut stream, 202, &[], "");
            return;
        };
        if body.get("method").is_none() {
            // Reply to a server-initiated request.
            state.received_replies.push(body.clone());
            respond(&mut stream, 202, &[], "");
            return;
        }
        let method = body["method"].as_str().unwrap_or("").to_string();
        if method == "tools/call" {
            state.call_count += 1;
        }
        if method == "tools/list" && state.changed_sent {
            // Serve the post-change tool set on rediscovery.
            let outcome = upstream_result(
                &method,
                &body,
                &FixtureState {
                    tools: state.tools_after_change.clone(),
                    call_error: state.call_error,
                    ..FixtureState::default()
                },
            );
            drop(state);
            let message = json!({ "jsonrpc": "2.0", "id": id, "result": outcome });
            finish_post(&mut stream, &handler_writer, &message, false, false, None);
            return;
        }
        let outcome = upstream_result(&method, &body, &state);
        let push_changed =
            method == "tools/list" && state.push_changed_after_list && !state.changed_sent;
        let push_ping = method == "tools/list" && state.push_ping_after_list && !state.ping_sent;
        if push_changed {
            state.changed_sent = true;
        }
        if push_ping {
            state.ping_sent = true;
        }
        let inline = state.inline_post_responses;
        drop(state);
        if let Some(error) = outcome.get("error") {
            let message = json!({ "jsonrpc": "2.0", "id": id, "error": error });
            finish_post(&mut stream, &handler_writer, &message, false, false, None);
            return;
        }
        let message = json!({ "jsonrpc": "2.0", "id": id, "result": outcome });
        finish_post(
            &mut stream,
            &handler_writer,
            &message,
            push_changed,
            push_ping,
            Some(inline),
        );
    }));
    let _ = &sse_writer;
    Fixture { server, state }
}

/// Answers one POST: inline JSON body, or 202 + the reply pushed as an SSE
/// `message` event (followed by any pending list-changed/ping frames).
fn finish_post(
    stream: &mut TcpStream,
    writer: &Arc<Mutex<Option<TcpStream>>>,
    message: &Value,
    push_changed: bool,
    push_ping: bool,
    inline_override: Option<bool>,
) {
    let inline = inline_override.unwrap_or(false);
    if inline {
        respond_json(stream, 200, &message.to_string());
    } else {
        respond(stream, 202, &[], "");
        push_event(writer, message);
    }
    if push_changed {
        push_event(
            writer,
            &json!({ "jsonrpc": "2.0", "method": "notifications/tools/list_changed" }),
        );
    }
    if push_ping {
        push_event(
            writer,
            &json!({ "jsonrpc": "2.0", "id": 9001, "method": "ping", "params": {} }),
        );
    }
}

fn sse_filter_config(fixture: &Fixture, extra: Value) -> String {
    let mut config = json!({
        "disabledTools": ["blocked"],
        "server": {
            "name": "sse-filtered",
            "timeoutMs": 5000,
            "transport": {
                "type": "sse",
                "url": format!("{}/sse", fixture.server.url()),
                "headers": { "x-custom": "1" }
            }
        }
    });
    config
        .as_object_mut()
        .unwrap()
        .extend(extra.as_object().unwrap().clone());
    encode_json(&config)
}

fn downstream_initialize(proc: &mut RelayProcess) {
    send(
        proc,
        &json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": {
                "protocolVersion": "2025-11-25",
                "capabilities": {},
                "clientInfo": { "name": "client", "version": "1" }
            }
        }),
    );
    let init = recv_json(proc);
    assert_eq!(init["result"]["protocolVersion"], "2025-11-25");
    send(
        proc,
        &json!({ "jsonrpc": "2.0", "method": "notifications/initialized" }),
    );
}

#[test]
fn filter_proxy_over_sse_filters_calls_and_reacts_to_list_changed_and_ping() {
    let fixture = start_fixture(FixtureState {
        tools: vec![
            json!({
                "name": "allowed",
                "inputSchema": { "type": "object", "properties": { "q": { "type": "string", "pattern": "[" } } }
            }),
            json!({ "name": "blocked", "inputSchema": { "type": "object" } }),
        ],
        tools_after_change: vec![
            json!({ "name": "allowed", "inputSchema": { "type": "object" } }),
            json!({ "name": "new_tool", "inputSchema": { "type": "object" } }),
        ],
        push_changed_after_list: true,
        push_ping_after_list: true,
        ..FixtureState::default()
    });
    let cfg = sse_filter_config(
        &fixture,
        json!({ "version": 2, "omitInvalidSchemaPatterns": true }),
    );
    let mut proc = RelayProcess::spawn(None, &[("PORACODE_MCP_FILTER_CONFIG_V2", &cfg)]);

    downstream_initialize(&mut proc);

    send(
        &mut proc,
        &json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {} }),
    );
    let listed = recv_json(&proc);
    let tools = listed["result"]["tools"].as_array().unwrap();
    assert_eq!(tools.len(), 1);
    assert_eq!(tools[0]["name"], "allowed");
    assert!(
        tools[0]["inputSchema"]["properties"]["q"]
            .get("pattern")
            .is_none()
    );

    // The SSE transport carried the configured headers and the announced
    // endpoint with its query string.
    let recorded = fixture.server.recorded();
    let get = recorded
        .iter()
        .find(|r| r.method == "GET")
        .expect("sse GET");
    assert_eq!(get.path, "/sse");
    assert_eq!(get.header("accept"), Some("text/event-stream"));
    assert_eq!(get.header("x-custom"), Some("1"));
    let post = recorded
        .iter()
        .find(|r| r.method == "POST" && r.json_body()["method"] == "tools/list")
        .expect("tools/list POST");
    assert_eq!(post.path, "/messages?sessionId=sse-test-1");

    // Server-initiated ping is answered over SSE without reaching downstream;
    // list_changed invalidates the cache so the next list rediscovers.
    thread::sleep(Duration::from_millis(150));
    {
        let state = fixture.state.lock().unwrap();
        assert!(
            state
                .received_replies
                .iter()
                .any(|reply| reply["id"] == 9001 && reply.get("result").is_some()),
            "ping reply missing: {:?}",
            state.received_replies
        );
    }
    send(
        &mut proc,
        &json!({ "jsonrpc": "2.0", "id": 3, "method": "tools/list", "params": {} }),
    );
    let relisted = recv_json(&proc);
    let names: Vec<&str> = relisted["result"]["tools"]
        .as_array()
        .unwrap()
        .iter()
        .map(|tool| tool["name"].as_str().unwrap())
        .collect();
    assert_eq!(names, vec!["allowed", "new_tool"]);

    // Disabled tools never reach upstream; allowed tools round-trip.
    send(
        &mut proc,
        &json!({
            "jsonrpc": "2.0",
            "id": 4,
            "method": "tools/call",
            "params": { "name": "blocked", "arguments": {} }
        }),
    );
    let blocked = recv_json(&proc);
    assert_eq!(blocked["result"]["isError"], true);
    send(
        &mut proc,
        &json!({
            "jsonrpc": "2.0",
            "id": 5,
            "method": "tools/call",
            "params": { "name": "allowed", "arguments": { "q": "hi" } }
        }),
    );
    let ok = recv_json(&proc);
    assert_eq!(ok["result"]["content"][0]["text"], "ran:allowed");
    assert_eq!(fixture.state.lock().unwrap().call_count, 1);

    proc.close_stdin();
    let status = proc.wait_exit(TIMEOUT).expect("process exit");
    assert!(status.success());
}

#[test]
fn schema_proxy_over_sse_rewrites_only_tool_schemas_and_forwards_reverse_requests() {
    let mut deep = json!({ "type": "string", "pattern": "[" });
    for _ in 0..11 {
        deep = json!({ "type": "object", "properties": { "x": deep } });
    }
    let deep_original = deep.clone();
    let fixture = start_fixture(FixtureState {
        tools: vec![
            json!({
                "name": "check_email",
                "inputSchema": {
                    "type": "object",
                    "properties": {
                        "bad": { "type": "string", "pattern": "[" },
                        "good": { "type": "string", "pattern": "^[a-z]+$" }
                    }
                }
            }),
            json!({ "name": "deep_tool", "description": "deep", "inputSchema": deep }),
        ],
        push_ping_after_list: true,
        ..FixtureState::default()
    });
    let cfg = encode_json(&json!({
        "version": 3,
        "schemaOnly": true,
        "omitInvalidSchemaPatterns": true,
        "maxSchemaDepth": 10,
        "disabledTools": [],
        "server": {
            "name": "sse-schema",
            "timeoutMs": 5000,
            "transport": {
                "type": "sse",
                "url": format!("{}/sse", fixture.server.url()),
                "headers": {}
            }
        }
    }));
    let mut proc = RelayProcess::spawn(None, &[("PORACODE_MCP_FILTER_CONFIG_V3", &cfg)]);

    send(
        &mut proc,
        &json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": {
                "protocolVersion": "2025-11-25",
                "capabilities": {},
                "clientInfo": { "name": "client", "version": "1" }
            }
        }),
    );
    let init = recv_json(&proc);
    assert_eq!(init["result"]["protocolVersion"], "2025-11-25");
    assert_eq!(init["result"]["serverInfo"]["name"], "sse-upstream");
    send(
        &mut proc,
        &json!({ "jsonrpc": "2.0", "method": "notifications/initialized" }),
    );

    send(
        &mut proc,
        &json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {} }),
    );
    // The tools/list reply and the server-initiated ping both arrive; order
    // between the POST worker and the SSE reader is not guaranteed.
    let mut listed = None;
    let mut ping = None;
    for _ in 0..2 {
        let message = recv_json(&proc);
        if message.get("method").is_some() {
            ping = Some(message);
        } else {
            listed = Some(message);
        }
    }
    let listed = listed.expect("tools/list reply");
    let tools = listed["result"]["tools"].as_array().unwrap();
    let email = &tools[0]["inputSchema"]["properties"];
    assert!(email["bad"].get("pattern").is_none());
    assert_eq!(email["good"]["pattern"], "^[a-z]+$");
    assert_ne!(
        tools[1]["inputSchema"], deep_original,
        "deep schema was not limited: {}",
        tools[1]["inputSchema"]
    );
    assert!(
        tools[1]["description"]
            .as_str()
            .unwrap_or_default()
            .contains("Original input JSON schema"),
        "limited schema keeps no provenance note: {}",
        tools[1]["description"]
    );

    // Resources pass through untouched (pattern preserved).
    send(
        &mut proc,
        &json!({ "jsonrpc": "2.0", "id": 3, "method": "resources/list", "params": {} }),
    );
    let resources = recv_json(&proc);
    assert_eq!(resources["result"]["resources"][0]["pattern"], "[");

    // The forwarded ping gets its reply from the downstream client.
    let ping = ping.expect("server ping forwarded downstream");
    assert_eq!(ping["id"], 9001);
    assert_eq!(ping["method"], "ping");
    send(
        &mut proc,
        &json!({ "jsonrpc": "2.0", "id": 9001, "result": {} }),
    );
    let deadline = std::time::Instant::now() + TIMEOUT;
    loop {
        {
            let state = fixture.state.lock().unwrap();
            if state
                .received_replies
                .iter()
                .any(|reply| reply["id"] == 9001 && reply.get("result").is_some())
            {
                break;
            }
        }
        assert!(
            std::time::Instant::now() < deadline,
            "ping reply never reached upstream"
        );
        thread::sleep(Duration::from_millis(10));
    }

    proc.close_stdin();
    let status = proc.wait_exit(TIMEOUT).expect("process exit");
    assert!(status.success());
}

#[test]
fn filter_proxy_over_sse_surfaces_upstream_errors() {
    let fixture = start_fixture(FixtureState {
        tools: vec![json!({ "name": "allowed", "inputSchema": { "type": "object" } })],
        call_error: true,
        ..FixtureState::default()
    });
    let cfg = sse_filter_config(&fixture, json!({}));
    let mut proc = RelayProcess::spawn(None, &[("PORACODE_MCP_FILTER_CONFIG", &cfg)]);
    downstream_initialize(&mut proc);
    send(
        &mut proc,
        &json!({
            "jsonrpc": "2.0",
            "id": 2,
            "method": "tools/call",
            "params": { "name": "allowed", "arguments": {} }
        }),
    );
    let reply = recv_json(&proc);
    assert_eq!(reply["error"]["code"], -32000);
    assert_eq!(reply["error"]["message"], "upstream exploded");
    proc.close_stdin();
    let status = proc.wait_exit(TIMEOUT).expect("process exit");
    assert!(status.success());
}

#[test]
fn filter_proxy_over_sse_accepts_inline_post_replies() {
    let fixture = start_fixture(FixtureState {
        tools: vec![json!({ "name": "allowed", "inputSchema": { "type": "object" } })],
        inline_post_responses: true,
        ..FixtureState::default()
    });
    let cfg = sse_filter_config(&fixture, json!({}));
    let mut proc = RelayProcess::spawn(None, &[("PORACODE_MCP_FILTER_CONFIG", &cfg)]);
    downstream_initialize(&mut proc);
    send(
        &mut proc,
        &json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {} }),
    );
    let listed = recv_json(&proc);
    assert_eq!(listed["result"]["tools"][0]["name"], "allowed");
    proc.close_stdin();
    let status = proc.wait_exit(TIMEOUT).expect("process exit");
    assert!(status.success());
}

#[test]
fn filter_proxy_isolates_an_unreachable_sse_upstream() {
    let cfg = encode_json(&json!({
        "version": 1,
        "isolateConnectionFailures": true,
        "disabledTools": [],
        "server": {
            "name": "sse-down",
            "timeoutMs": 1200,
            "transport": {
                "type": "sse",
                "url": "http://127.0.0.1:9/sse",
                "headers": {}
            }
        }
    }));
    let mut proc = RelayProcess::spawn(None, &[("PORACODE_MCP_FILTER_CONFIG_V1", &cfg)]);
    downstream_initialize(&mut proc);
    send(
        &mut proc,
        &json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {} }),
    );
    let listed = recv_json(&proc);
    let tools = listed["result"]["tools"].as_array().unwrap();
    assert_eq!(tools.len(), 1);
    assert_eq!(tools[0]["name"], "poracode_mcp_unavailable");
    assert!(
        tools[0]["description"]
            .as_str()
            .unwrap()
            .contains("MCP server \"sse-down\" could not connect")
    );
    send(
        &mut proc,
        &json!({
            "jsonrpc": "2.0",
            "id": 3,
            "method": "tools/call",
            "params": { "name": "anything", "arguments": {} }
        }),
    );
    let call = recv_json(&proc);
    assert_eq!(call["result"]["isError"], true);
    assert!(
        call["result"]["content"][0]["text"]
            .as_str()
            .unwrap()
            .contains("could not connect")
    );
    proc.close_stdin();
    let status = proc.wait_exit(TIMEOUT).expect("process exit");
    assert!(status.success());
}

#[test]
fn https_filter_upstream_is_accepted_by_config() {
    // An unreachable https upstream must fail as a connection failure, never
    // as an unsupported-configuration rejection.
    let cfg = encode_json(&json!({
        "disabledTools": [],
        "server": {
            "name": "https-down",
            "timeoutMs": 1500,
            "transport": {
                "type": "http",
                "url": "https://127.0.0.1:9/mcp",
                "headers": {}
            }
        }
    }));
    let mut proc = RelayProcess::spawn(None, &[("PORACODE_MCP_FILTER_CONFIG", &cfg)]);
    let status = proc.wait_exit(TIMEOUT).expect("process exit");
    assert!(!status.success());
    let stderr = proc.stderr().join("\n");
    assert!(
        !stderr.contains("Unsupported MCP filter configuration"),
        "https config rejected: {stderr}"
    );
}
