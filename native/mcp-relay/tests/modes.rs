//! End-to-end integration tests for the three additional launch modes in
//! `poracode-mcp-relay` (`PORACODE_MCP_STDIO_CONFIG`, `schema_proxy`, and
//! `filter_proxy`), exercising real OS processes and sockets with zero
//! external runtime dependencies.

#![allow(clippy::unwrap_used, clippy::expect_used)]

mod common;

use base64::Engine;
use common::*;
use serde_json::{Value, json};
use std::io::{Read, Write};
use std::process::{Command, Stdio};
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

const TIMEOUT: Duration = Duration::from_secs(5);

fn encode_json(value: &Value) -> String {
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(value.to_string().as_bytes())
}

#[test]
fn scoped_launch_ignores_other_inherited_envelopes() {
    let dir = launch_fixture();
    let selected = dir.join("config");
    let config = encode_json(&json!({
        "version": 1,
        "server": { "transport": { "type": "stdio", "command": RELAY_BIN, "args": ["--hello"] } }
    }));
    std::fs::write(&selected, config).expect("write config");
    let output = Command::new(RELAY_BIN)
        .arg("--launch-file")
        .arg(&selected)
        .env("PORACODE_MCP_FILTER_CONFIG_V3", "invalid-inherited-filter")
        .stdin(Stdio::null())
        .output()
        .expect("run scoped launcher");
    assert!(output.status.success());
    let hello: Value = serde_json::from_slice(&output.stdout).expect("hello json");
    assert_eq!(hello["helper"], "poracode-mcp-relay");
    std::fs::remove_dir_all(dir).expect("remove fixture");
}

#[test]
fn invalid_scoped_launch_does_not_fall_back_or_print_configuration() {
    let dir = launch_fixture();
    let selected = dir.join("config");
    std::fs::write(&selected, "private-invalid-config").expect("write config");
    let output = Command::new(RELAY_BIN)
        .arg("--launch-file")
        .arg(&selected)
        .env("PORACODE_MCP_STDIO_CONFIG", "invalid-inherited-config")
        .output()
        .expect("run invalid scoped launcher");
    assert!(!output.status.success());
    assert!(output.stdout.is_empty());
    assert_eq!(
        String::from_utf8_lossy(&output.stderr).trim(),
        "Invalid MCP launch configuration"
    );
    std::fs::remove_dir_all(dir).expect("remove fixture");
}

fn launch_fixture() -> std::path::PathBuf {
    let root = std::env::temp_dir()
        .canonicalize()
        .expect("temporary directory");
    // Tests that start in the same clock tick still need their own folder.
    static NEXT: AtomicUsize = AtomicUsize::new(0);
    let serial = NEXT.fetch_add(1, Ordering::Relaxed);
    let nonce = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .expect("clock")
        .as_nanos();
    let dir = root.join(format!(
        "poracode-mcp-launch-{}-{nonce}-{serial}",
        std::process::id()
    ));
    std::fs::create_dir(&dir).expect("create fixture");
    dir
}

#[test]
fn scoped_http_relay_preserves_initialization_and_image_content() {
    let image = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=";
    let init_result = json!({
        "protocolVersion":"2025-03-26",
        "capabilities":{"tools":{}},
        "serverInfo":{"name":"synthetic","version":"1"},
        "instructions":"Synthetic server instructions",
        "_meta":{"synthetic":"initialize"}
    });
    let tool_result = json!({
        "content":[{"type":"image","mimeType":"image/png","data":image}],
        "_meta":{"synthetic":"tool-result"},
        "isError":false
    });
    let init_reply = init_result.clone();
    let tool_reply = tool_result.clone();
    let server = MockServer::start(Arc::new(move |request, mut stream| {
        let body = request.json_body();
        let result = match body["method"].as_str() {
            Some("initialize") => &init_reply,
            Some("tools/call") => &tool_reply,
            _ => return respond_json(&mut stream, 400, "{}"),
        };
        let response = json!({"jsonrpc":"2.0","id":body["id"],"result":result});
        respond_json(&mut stream, 200, &response.to_string());
    }));
    let dir = launch_fixture();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700)).unwrap();
    }
    let file = dir.join("config");
    let config = encode_json(&json!({
        "version":1,"kind":"httpRelay","url":server.url(),
        "headers":{"x-synthetic":"fixture"},"timeoutMs":5000,"disabledTools":[]
    }));
    std::fs::write(&file, config).unwrap();
    let mut relay = RelayProcess::spawn_launch_file(
        &file,
        &[
            ("PORACODE_MCP_FILTER_CONFIG_V3", "invalid-inherited-filter"),
            ("PORACODE_MCP_HTTP_RELAY_CONFIG", "invalid-inherited-relay"),
            ("PORACODE_MCP_STDIO_CONFIG", "invalid-inherited-stdio"),
        ],
    );
    let init_params = json!({
        "protocolVersion":"2025-03-26","capabilities":{},
        "clientInfo":{"name":"synthetic","version":"1"},
        "_meta":{"synthetic":"init-request"}
    });
    relay.send(
        &json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":init_params}).to_string(),
    );
    let init: Value =
        serde_json::from_str(&relay.recv(TIMEOUT).expect("initialize reply")).unwrap();
    assert_eq!(init["result"], init_result);
    let call_params = json!({
        "name":"synthetic-image","arguments":{"value":"fixture"},
        "_meta":{"synthetic":"call-request"}
    });
    relay.send(
        &json!({"jsonrpc":"2.0","id":2,"method":"tools/call","params":call_params}).to_string(),
    );
    let reply: Value = serde_json::from_str(&relay.recv(TIMEOUT).expect("tool reply")).unwrap();
    assert_eq!(reply["result"], tool_result);
    let requests = server.wait_for_requests(2, TIMEOUT);
    assert_eq!(requests.len(), 2);
    assert_eq!(requests[0].json_body()["params"], init_params);
    assert_eq!(requests[1].json_body()["params"], call_params);
    for request in requests {
        assert_eq!(request.header("x-synthetic"), Some("fixture"));
    }
    relay.close_stdin();
    assert!(
        relay
            .wait_exit(TIMEOUT)
            .is_some_and(|status| status.success())
    );
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn scoped_launch_rejects_relative_oversized_and_linked_files() {
    let dir = launch_fixture();
    let file = dir.join("config");
    std::fs::write(&file, vec![b'A'; 1024 * 1024 + 1]).expect("write oversized config");
    assert!(poracode_mcp_relay::config::load_launch_file(std::path::Path::new("config")).is_err());
    assert!(poracode_mcp_relay::config::load_launch_file(&file).is_err());
    let valid = encode_json(&json!({
        "version": 1,
        "server": { "transport": { "type": "stdio", "command": "test" } }
    }));
    std::fs::write(&file, valid).expect("write valid config");
    assert!(poracode_mcp_relay::config::load_launch_file(&file).is_ok());
    #[cfg(unix)]
    {
        let link = dir.join("link");
        std::os::unix::fs::symlink(&file, &link).expect("create link");
        assert!(poracode_mcp_relay::config::load_launch_file(&link).is_err());
        let parent = dir.join("parent");
        std::os::unix::fs::symlink(&dir, &parent).expect("create parent link");
        assert!(poracode_mcp_relay::config::load_launch_file(&parent.join("config")).is_err());
    }
    std::fs::remove_dir_all(dir).expect("remove fixture");
}

fn recv_json(proc: &RelayProcess) -> Value {
    let line = proc.recv(TIMEOUT).expect("expected stdout line");
    serde_json::from_str(&line).expect("expected json line")
}

#[test]
fn stdio_launcher_executes_child_with_cwd_and_scrubs_config_env() {
    let temp_dir = std::env::temp_dir();
    let cfg = encode_json(&json!({
        "version": 1,
        "server": {
            "name": "hello-check",
            "transport": {
                "type": "stdio",
                "command": RELAY_BIN,
                "args": ["--hello"],
                "cwd": temp_dir.to_string_lossy(),
                "env": { "CUSTOM_KEY": "present" }
            }
        }
    }));

    let mut cmd = Command::new(RELAY_BIN);
    for key in poracode_mcp_relay::config::MCP_HELPER_CONFIG_ENVS {
        cmd.env_remove(key);
    }
    let output = cmd
        .env("PORACODE_MCP_STDIO_CONFIG", &cfg)
        .stdin(Stdio::null())
        .output()
        .expect("run stdio launcher");

    assert!(output.status.success());
    let parsed: Value = serde_json::from_slice(&output.stdout).expect("hello json");
    assert_eq!(parsed["helper"], "poracode-mcp-relay");
    assert_eq!(parsed["helperVersion"], env!("CARGO_PKG_VERSION"));
}

#[test]
fn stdio_launcher_reports_clean_message_when_command_missing() {
    let cfg = encode_json(&json!({
        "version": 1,
        "server": {
            "name": "missing-bin",
            "transport": {
                "type": "stdio",
                "command": "poracode-definitely-nonexistent-binary-xyz-999",
                "args": []
            }
        }
    }));

    let mut cmd = Command::new(RELAY_BIN);
    for key in poracode_mcp_relay::config::MCP_HELPER_CONFIG_ENVS {
        cmd.env_remove(key);
    }
    let output = cmd
        .env("PORACODE_MCP_STDIO_CONFIG", &cfg)
        .stdin(Stdio::null())
        .output()
        .expect("run stdio launcher");

    assert!(!output.status.success());
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        stderr.contains("Poracode could not start the MCP server."),
        "unexpected stderr: {stderr}"
    );
}

#[test]
fn schema_proxy_preserves_content_length_and_normalizes_only_tool_schemas() {
    let server = MockServer::start(Arc::new(|req, mut stream| {
        if req.method == "DELETE" {
            respond(&mut stream, 200, &[], "");
            return;
        }
        let body = req.json_body();
        let method = body["method"].as_str().unwrap_or("");
        if body.get("id").is_none() {
            respond(&mut stream, 202, &[], "");
            return;
        }
        let id = body["id"].clone();
        let result = match method {
            "initialize" => json!({
                "protocolVersion": "2025-03-26",
                "capabilities": { "tools": {}, "resources": {} },
                "serverInfo": { "name": "mock", "version": "1.0.0" }
            }),
            "tools/list" => json!({
                "tools": [{
                    "name": "validate_email",
                    "inputSchema": {
                        "type": "object",
                        "properties": {
                            "bad": { "type": "string", "pattern": "[" },
                            "good": { "type": "string", "pattern": "^[a-z]+$" }
                        }
                    }
                }]
            }),
            "resources/list" => json!({
                "resources": [{ "uri": "file:///keep", "name": "keep", "pattern": "[" }]
            }),
            _ => json!({}),
        };
        respond_json(
            &mut stream,
            200,
            &json!({ "jsonrpc": "2.0", "id": id, "result": result }).to_string(),
        );
    }));

    // Nest stdio_launcher -> http schema_proxy under stdio schema_proxy to
    // exercise Content-Length framing on both stdio and HTTP plus outer
    // PORACODE_MCP_FILTER_CONFIG_V2 precedence over inner PORACODE_MCP_STDIO_CONFIG.
    let inner_http_schema_cfg = encode_json(&json!({
        "version": 2,
        "omitInvalidSchemaPatterns": true,
        "schemaOnly": true,
        "disabledTools": [],
        "server": {
            "name": "inner-http",
            "transport": {
                "type": "http",
                "url": server.url()
            }
        }
    }));
    let inner_stdio_cfg = encode_json(&json!({
        "version": 1,
        "server": {
            "name": "inner-stdio",
            "transport": {
                "type": "stdio",
                "command": RELAY_BIN,
                "env": { "PORACODE_MCP_FILTER_CONFIG_V2": inner_http_schema_cfg }
            }
        }
    }));
    let schema_cfg = encode_json(&json!({
        "version": 2,
        "omitInvalidSchemaPatterns": true,
        "schemaOnly": true,
        "disabledTools": [],
        "server": {
            "name": "nested-schema",
            "transport": {
                "type": "stdio",
                "command": RELAY_BIN,
                "args": [],
                "env": { "PORACODE_MCP_STDIO_CONFIG": inner_stdio_cfg }
            }
        }
    }));

    let mut child = Command::new(RELAY_BIN)
        .env("PORACODE_MCP_STDIO_CONFIG", &inner_stdio_cfg)
        .env("PORACODE_MCP_FILTER_CONFIG_V2", &schema_cfg)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn schema proxy");

    let mut stdin = child.stdin.take().unwrap();
    let mut stdout = child.stdout.take().unwrap();

    let write_cl = |stdin: &mut std::process::ChildStdin, msg: &Value| {
        let s = msg.to_string();
        write!(stdin, "Content-Length: {}\r\n\r\n{}", s.len(), s).unwrap();
        stdin.flush().unwrap();
    };
    let read_cl = |stdout: &mut std::process::ChildStdout| -> Value {
        let mut hdr = Vec::new();
        let mut byte = [0u8; 1];
        while !hdr.ends_with(b"\r\n\r\n") {
            stdout.read_exact(&mut byte).unwrap();
            hdr.push(byte[0]);
        }
        let hdr_str = std::str::from_utf8(&hdr).unwrap();
        let len: usize = hdr_str
            .lines()
            .find_map(|l| l.strip_prefix("Content-Length: "))
            .unwrap()
            .trim()
            .parse()
            .unwrap();
        let mut body = vec![0u8; len];
        stdout.read_exact(&mut body).unwrap();
        serde_json::from_slice(&body).unwrap()
    };

    write_cl(
        &mut stdin,
        &json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": {
                "protocolVersion": "2025-03-26",
                "capabilities": {},
                "clientInfo": { "name": "test", "version": "1" }
            }
        }),
    );
    let init_resp = read_cl(&mut stdout);
    assert_eq!(init_resp["result"]["protocolVersion"], "2025-03-26");

    write_cl(
        &mut stdin,
        &json!({ "jsonrpc": "2.0", "method": "notifications/initialized" }),
    );
    write_cl(
        &mut stdin,
        &json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {} }),
    );
    let tools_resp = read_cl(&mut stdout);
    let props = &tools_resp["result"]["tools"][0]["inputSchema"]["properties"];
    assert!(props["bad"].get("pattern").is_none());
    assert_eq!(props["good"]["pattern"], "^[a-z]+$");

    write_cl(
        &mut stdin,
        &json!({ "jsonrpc": "2.0", "id": 3, "method": "resources/list", "params": {} }),
    );
    let res_resp = read_cl(&mut stdout);
    assert_eq!(res_resp["result"]["resources"][0]["pattern"], "[");

    drop(stdin);
    let status = child.wait().unwrap();
    assert!(status.success());
}

#[test]
fn filter_proxy_paginates_filters_normalizes_and_blocks_disabled_or_app_only_tools() {
    let call_count = Arc::new(AtomicUsize::new(0));
    let call_count_srv = Arc::clone(&call_count);

    let server = MockServer::start(Arc::new(move |req, mut stream| {
        if req.method == "DELETE" {
            respond(&mut stream, 200, &[], "");
            return;
        }
        let body = req.json_body();
        let method = body["method"].as_str().unwrap_or("");
        if body.get("id").is_none() {
            respond(&mut stream, 202, &[], "");
            return;
        }
        let id = body["id"].clone();
        let result = match method {
            "initialize" => json!({
                "protocolVersion": "2025-11-25",
                "capabilities": { "tools": { "listChanged": true } },
                "serverInfo": { "name": "upstream", "version": "1.0.0" }
            }),
            "tools/list" => {
                let cursor = body["params"]["cursor"].as_str();
                if cursor.is_none() {
                    json!({
                        "tools": [
                            {
                                "name": "allowed",
                                "inputSchema": {
                                    "type": "object",
                                    "properties": { "q": { "type": "string", "pattern": "[" } }
                                }
                            },
                            {
                                "name": "blocked",
                                "inputSchema": { "type": "object" }
                            }
                        ],
                        "nextCursor": "page-2"
                    })
                } else {
                    json!({
                        "tools": [
                            {
                                "name": "app_hidden",
                                "inputSchema": { "type": "object" },
                                "_meta": { "ui": { "visibility": ["app"] } }
                            }
                        ]
                    })
                }
            }
            "tools/call" => {
                call_count_srv.fetch_add(1, Ordering::SeqCst);
                json!({
                    "content": [{ "type": "text", "text": format!("ran:{}", body["params"]["name"].as_str().unwrap_or("")) }]
                })
            }
            _ => json!({}),
        };
        respond_json(
            &mut stream,
            200,
            &json!({ "jsonrpc": "2.0", "id": id, "result": result }).to_string(),
        );
    }));

    let filter_cfg = encode_json(&json!({
        "version": 2,
        "omitInvalidSchemaPatterns": true,
        "disabledTools": ["blocked"],
        "server": {
            "name": "filtered-http",
            "timeoutMs": 5000,
            "transport": {
                "type": "http",
                "url": server.url(),
                "headers": { "x-custom": "1" }
            }
        }
    }));

    let mut proc = RelayProcess::spawn(None, &[("PORACODE_MCP_FILTER_CONFIG_V2", &filter_cfg)]);
    proc.send(
        &json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": {
                "protocolVersion": "2025-11-25",
                "capabilities": {},
                "clientInfo": { "name": "client", "version": "1" }
            }
        })
        .to_string(),
    );
    let init = recv_json(&proc);
    assert_eq!(init["result"]["serverInfo"]["name"], "filtered-http");

    proc.send(&json!({ "jsonrpc": "2.0", "method": "notifications/initialized" }).to_string());
    proc.send(
        &json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {} }).to_string(),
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

    // Disabled tool is rejected locally without hitting upstream.
    proc.send(
        &json!({
            "jsonrpc": "2.0",
            "id": 3,
            "method": "tools/call",
            "params": { "name": "blocked", "arguments": {} }
        })
        .to_string(),
    );
    let blocked = recv_json(&proc);
    assert_eq!(blocked["result"]["isError"], true);
    assert_eq!(
        blocked["result"]["content"][0]["text"],
        "Tool disabled by Poracode: blocked"
    );

    // App-only hidden tool is rejected locally without hitting upstream.
    proc.send(
        &json!({
            "jsonrpc": "2.0",
            "id": 4,
            "method": "tools/call",
            "params": { "name": "app_hidden", "arguments": {} }
        })
        .to_string(),
    );
    let hidden = recv_json(&proc);
    assert_eq!(hidden["result"]["isError"], true);
    assert_eq!(
        hidden["result"]["content"][0]["text"],
        "Tool is not visible to the model: app_hidden"
    );
    assert_eq!(call_count.load(Ordering::SeqCst), 0);

    // Allowed tool forwards to upstream.
    proc.send(
        &json!({
            "jsonrpc": "2.0",
            "id": 5,
            "method": "tools/call",
            "params": { "name": "allowed", "arguments": { "q": "hi" } }
        })
        .to_string(),
    );
    let ok = recv_json(&proc);
    assert_eq!(ok["result"]["content"][0]["text"], "ran:allowed");
    assert_eq!(call_count.load(Ordering::SeqCst), 1);

    proc.close_stdin();
    let status = proc.wait_exit(TIMEOUT).expect("process exit");
    assert!(status.success());
}

#[test]
fn v3_filter_limits_deep_schemas_and_omits_invalid_patterns() {
    let mut deep = json!({ "type": "string", "pattern": "[" });
    for _ in 0..11 {
        deep = json!({ "type": "object", "properties": { "x": deep } });
    }
    let deep_for_server = deep.clone();

    let server = MockServer::start(Arc::new(move |req, mut stream| {
        if req.method == "DELETE" {
            respond(&mut stream, 200, &[], "");
            return;
        }
        let body = req.json_body();
        if body.get("id").is_none() {
            respond(&mut stream, 202, &[], "");
            return;
        }
        let id = body["id"].clone();
        let method = body["method"].as_str().unwrap_or("");
        let result = match method {
            "initialize" => json!({
                "protocolVersion": "2025-11-25",
                "capabilities": { "tools": {} },
                "serverInfo": { "name": "v3-http", "version": "1" }
            }),
            "tools/list" => json!({
                "tools": [{
                    "name": "deep_tool",
                    "description": "deep fixture",
                    "inputSchema": deep_for_server
                }, {
                    "name": "shallow_tool",
                    "inputSchema": {
                        "type": "object",
                        "properties": { "email": { "type": "string", "pattern": "[" } }
                    }
                }]
            }),
            _ => json!({}),
        };
        respond_json(
            &mut stream,
            200,
            &json!({ "jsonrpc": "2.0", "id": id, "result": result }).to_string(),
        );
    }));

    let v3_cfg = encode_json(&json!({
        "version": 3,
        "maxSchemaDepth": 10,
        "omitInvalidSchemaPatterns": true,
        "disabledTools": [],
        "server": {
            "name": "v3-http",
            "timeoutMs": 5000,
            "transport": {
                "type": "http",
                "url": server.url(),
                "headers": {}
            }
        }
    }));

    let mut proc = RelayProcess::spawn(None, &[("PORACODE_MCP_FILTER_CONFIG_V3", &v3_cfg)]);
    proc.send(
        &json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": {
                "protocolVersion": "2025-11-25",
                "capabilities": {},
                "clientInfo": { "name": "client", "version": "1" }
            }
        })
        .to_string(),
    );
    let _ = recv_json(&proc);
    proc.send(&json!({ "jsonrpc": "2.0", "method": "notifications/initialized" }).to_string());
    proc.send(
        &json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {} }).to_string(),
    );
    let listed = recv_json(&proc);
    let tools = listed["result"]["tools"].as_array().unwrap();
    assert_eq!(tools.len(), 2);
    assert!(
        tools[0]["description"]
            .as_str()
            .unwrap()
            .contains(&serde_json::to_string(&deep).unwrap())
    );
    assert_ne!(tools[0]["inputSchema"], deep);
    assert!(
        tools[1]["inputSchema"]["properties"]["email"]
            .get("pattern")
            .is_none()
    );

    proc.close_stdin();
    let status = proc.wait_exit(TIMEOUT).expect("process exit");
    assert!(status.success());
}

fn isolated_filter_config(
    version: u8,
    name: &str,
    transport: Value,
    disabled: &[&str],
    omit_invalid_patterns: bool,
) -> String {
    encode_json(&json!({
        "version": version,
        "isolateConnectionFailures": true,
        "omitInvalidSchemaPatterns": omit_invalid_patterns,
        "disabledTools": disabled,
        "server": {
            "name": name,
            "timeoutMs": 5000,
            "transport": transport
        }
    }))
}

fn send_initialize(proc: &mut RelayProcess, expected_name: &str) {
    proc.send(
        &json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": {
                "protocolVersion": "2025-11-25",
                "capabilities": {},
                "clientInfo": { "name": "client", "version": "1" }
            }
        })
        .to_string(),
    );
    let init = recv_json(proc);
    assert_eq!(init["result"]["serverInfo"]["name"], expected_name);
    proc.send(&json!({ "jsonrpc": "2.0", "method": "notifications/initialized" }).to_string());
}

fn unavailable_text(name: &str) -> String {
    format!(
        "MCP server \"{name}\" could not connect. Its tools are unavailable for this session. Fix its connection or sign-in, then start a new session to use them."
    )
}

fn call_failure_text(name: &str) -> String {
    format!("MCP server \"{name}\" could not complete this tool call.")
}

fn is_tools_call(req: &RecordedRequest) -> bool {
    req.json_body()["method"].as_str() == Some("tools/call")
}

fn is_tools_list(req: &RecordedRequest) -> bool {
    req.json_body()["method"].as_str() == Some("tools/list")
}

#[test]
fn filter_proxy_isolates_connect_failure_and_keeps_the_downstream_alive() {
    let server = MockServer::start(Arc::new(|_req, mut stream| {
        respond(
            &mut stream,
            401,
            &[("content-type", "text/plain")],
            "Unauthorized private-fixture-token",
        );
    }));
    let cfg = isolated_filter_config(
        1,
        "broken-auth",
        json!({ "type": "http", "url": server.url(), "headers": {} }),
        &[],
        false,
    );
    let mut proc = RelayProcess::spawn(None, &[("PORACODE_MCP_FILTER_CONFIG_V1", &cfg)]);
    send_initialize(&mut proc, "broken-auth");

    proc.send(
        &json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {} }).to_string(),
    );
    let listed = recv_json(&proc);
    let tools = listed["result"]["tools"].as_array().unwrap();
    assert_eq!(tools.len(), 1);
    assert_eq!(tools[0]["name"], "poracode_mcp_unavailable");
    assert_eq!(tools[0]["description"], unavailable_text("broken-auth"));
    assert_eq!(tools[0]["inputSchema"], json!({ "type": "object" }));

    for (id, tool) in [(3, "poracode_mcp_unavailable"), (4, "alpha")] {
        proc.send(
            &json!({
                "jsonrpc": "2.0",
                "id": id,
                "method": "tools/call",
                "params": { "name": tool, "arguments": {} }
            })
            .to_string(),
        );
        let called = recv_json(&proc);
        assert_eq!(called["result"]["isError"], true);
        assert_eq!(
            called["result"]["content"][0]["text"],
            unavailable_text("broken-auth")
        );
        assert!(!called.to_string().contains("private-fixture-token"));
    }

    // No reconnect: the dead upstream was contacted exactly once (initialize).
    assert_eq!(server.recorded().len(), 1);

    proc.send(&json!({ "jsonrpc": "2.0", "id": 5, "method": "ping", "params": {} }).to_string());
    assert_eq!(recv_json(&proc)["result"], json!({}));

    proc.close_stdin();
    let status = proc.wait_exit(TIMEOUT).expect("process exit");
    assert!(status.success(), "isolation must exit 0 on downstream EOF");
}

#[test]
fn filter_proxy_isolates_tools_list_failure_without_dropping_the_downstream() {
    let server = MockServer::start(Arc::new(|req, mut stream| {
        if req.method == "DELETE" {
            respond(&mut stream, 200, &[], "");
            return;
        }
        let body = req.json_body();
        if body.get("id").is_none() {
            respond(&mut stream, 202, &[], "");
            return;
        }
        let id = body["id"].clone();
        let reply = match body["method"].as_str() {
            Some("initialize") => json!({
                "jsonrpc": "2.0",
                "id": id,
                "result": {
                    "protocolVersion": "2025-11-25",
                    "capabilities": { "tools": {} },
                    "serverInfo": { "name": "list-failure", "version": "1" }
                }
            }),
            Some("tools/list") => json!({
                "jsonrpc": "2.0",
                "id": id,
                "error": { "code": -32603, "message": "fixture list failure" }
            }),
            _ => json!({ "jsonrpc": "2.0", "id": id, "result": {} }),
        };
        respond_json(&mut stream, 200, &reply.to_string());
    }));
    let cfg = isolated_filter_config(
        1,
        "list-failure",
        json!({ "type": "http", "url": server.url(), "headers": {} }),
        &[],
        false,
    );
    let mut proc = RelayProcess::spawn(None, &[("PORACODE_MCP_FILTER_CONFIG_V1", &cfg)]);
    send_initialize(&mut proc, "list-failure");

    proc.send(
        &json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {} }).to_string(),
    );
    let listed = recv_json(&proc);
    assert_eq!(
        listed["result"]["tools"][0]["name"],
        "poracode_mcp_unavailable"
    );

    // A failed discovery is sticky and must not be retried.
    proc.send(
        &json!({ "jsonrpc": "2.0", "id": 3, "method": "tools/list", "params": {} }).to_string(),
    );
    let again = recv_json(&proc);
    assert_eq!(
        again["result"]["tools"][0]["name"],
        "poracode_mcp_unavailable"
    );
    assert_eq!(
        server
            .recorded()
            .iter()
            .filter(|req| is_tools_list(req))
            .count(),
        1
    );

    proc.send(
        &json!({
            "jsonrpc": "2.0",
            "id": 4,
            "method": "tools/call",
            "params": { "name": "alpha", "arguments": {} }
        })
        .to_string(),
    );
    let called = recv_json(&proc);
    assert_eq!(called["result"]["isError"], true);
    assert_eq!(
        called["result"]["content"][0]["text"],
        unavailable_text("list-failure")
    );
    assert_eq!(
        server
            .recorded()
            .iter()
            .filter(|req| is_tools_call(req))
            .count(),
        0
    );

    proc.close_stdin();
    let status = proc.wait_exit(TIMEOUT).expect("process exit");
    assert!(status.success());
}

#[test]
fn filter_proxy_reports_a_call_failure_without_poisoning_later_requests() {
    let server = MockServer::start(Arc::new(|req, mut stream| {
        if req.method == "DELETE" {
            respond(&mut stream, 200, &[], "");
            return;
        }
        let body = req.json_body();
        if body.get("id").is_none() {
            respond(&mut stream, 202, &[], "");
            return;
        }
        let id = body["id"].clone();
        let reply = match body["method"].as_str() {
            Some("initialize") => json!({
                "jsonrpc": "2.0",
                "id": id,
                "result": {
                    "protocolVersion": "2025-11-25",
                    "capabilities": { "tools": {} },
                    "serverInfo": { "name": "call-failure", "version": "1" }
                }
            }),
            Some("tools/list") => json!({
                "jsonrpc": "2.0",
                "id": id,
                "result": {
                    "tools": [{
                        "name": "alpha",
                        "inputSchema": {
                            "type": "object",
                            "properties": { "q": { "type": "string", "pattern": "[" } }
                        }
                    }]
                }
            }),
            Some("tools/call") => json!({
                "jsonrpc": "2.0",
                "id": id,
                "error": { "code": -32603, "message": "fixture call failure" }
            }),
            _ => json!({ "jsonrpc": "2.0", "id": id, "result": {} }),
        };
        respond_json(&mut stream, 200, &reply.to_string());
    }));
    // V2 + isolation also normalizes schemas on the healthy path.
    let cfg = isolated_filter_config(
        2,
        "call-failure",
        json!({ "type": "http", "url": server.url(), "headers": {} }),
        &[],
        true,
    );
    let mut proc = RelayProcess::spawn(None, &[("PORACODE_MCP_FILTER_CONFIG_V2", &cfg)]);
    send_initialize(&mut proc, "call-failure");

    proc.send(
        &json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {} }).to_string(),
    );
    let listed = recv_json(&proc);
    assert_eq!(listed["result"]["tools"][0]["name"], "alpha");
    assert!(
        listed["result"]["tools"][0]["inputSchema"]["properties"]["q"]
            .get("pattern")
            .is_none()
    );

    for id in [3, 5] {
        proc.send(
            &json!({
                "jsonrpc": "2.0",
                "id": id,
                "method": "tools/call",
                "params": { "name": "alpha", "arguments": {} }
            })
            .to_string(),
        );
        let called = recv_json(&proc);
        assert_eq!(called["result"]["isError"], true);
        assert_eq!(
            called["result"]["content"][0]["text"],
            call_failure_text("call-failure")
        );
        if id == 3 {
            proc.send(
                &json!({ "jsonrpc": "2.0", "id": 4, "method": "tools/list", "params": {} })
                    .to_string(),
            );
            let healthy = recv_json(&proc);
            assert_eq!(healthy["result"]["tools"][0]["name"], "alpha");
        }
    }

    proc.close_stdin();
    let status = proc.wait_exit(TIMEOUT).expect("process exit");
    assert!(status.success());
}

#[test]
fn filter_proxy_isolates_stdio_spawn_failure() {
    let cfg = isolated_filter_config(
        1,
        "missing-stdio",
        json!({
            "type": "stdio",
            "command": "poracode-definitely-nonexistent-binary-xyz-999",
            "args": []
        }),
        &[],
        false,
    );
    let mut proc = RelayProcess::spawn(None, &[("PORACODE_MCP_FILTER_CONFIG_V1", &cfg)]);
    send_initialize(&mut proc, "missing-stdio");

    proc.send(
        &json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {} }).to_string(),
    );
    let listed = recv_json(&proc);
    assert_eq!(
        listed["result"]["tools"][0]["name"],
        "poracode_mcp_unavailable"
    );
    proc.send(
        &json!({
            "jsonrpc": "2.0",
            "id": 3,
            "method": "tools/call",
            "params": { "name": "alpha", "arguments": {} }
        })
        .to_string(),
    );
    let called = recv_json(&proc);
    assert_eq!(
        called["result"]["content"][0]["text"],
        unavailable_text("missing-stdio")
    );

    proc.close_stdin();
    let status = proc.wait_exit(TIMEOUT).expect("process exit");
    assert!(status.success());
}

#[test]
fn filter_proxy_isolates_an_upstream_that_exits_before_initialize() {
    let cfg = isolated_filter_config(
        1,
        "early-exit",
        json!({ "type": "stdio", "command": RELAY_BIN, "args": ["--hello"], "env": {} }),
        &[],
        false,
    );
    let mut proc = RelayProcess::spawn(None, &[("PORACODE_MCP_FILTER_CONFIG_V1", &cfg)]);
    send_initialize(&mut proc, "early-exit");

    proc.send(
        &json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {} }).to_string(),
    );
    let listed = recv_json(&proc);
    assert_eq!(
        listed["result"]["tools"][0]["name"],
        "poracode_mcp_unavailable"
    );

    proc.close_stdin();
    let status = proc.wait_exit(TIMEOUT).expect("process exit");
    assert!(status.success());
}

#[test]
fn filter_proxy_without_isolation_still_exits_on_connect_failure() {
    let server = MockServer::start(Arc::new(|_req, mut stream| {
        respond(&mut stream, 401, &[("content-type", "text/plain")], "no");
    }));
    let cfg = encode_json(&json!({
        "version": 1,
        "disabledTools": [],
        "server": {
            "name": "no-isolation",
            "timeoutMs": 5000,
            "transport": { "type": "http", "url": server.url(), "headers": {} }
        }
    }));
    let mut proc = RelayProcess::spawn(None, &[("PORACODE_MCP_FILTER_CONFIG_V1", &cfg)]);
    let status = proc.wait_exit(TIMEOUT).expect("process exit");
    assert!(!status.success());
}
