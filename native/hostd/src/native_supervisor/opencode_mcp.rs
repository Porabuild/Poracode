use std::collections::{BTreeMap, BTreeSet};
use std::net::SocketAddr;
use std::time::{Duration, Instant};

use base64::{Engine as _, engine::general_purpose::STANDARD};
use serde_json::{Value, json};
use url::Url;

use super::{McpServer, UserMcpServer, UserMcpTransport};

/// What a session may do without asking, from the thread's approval choice.
pub(super) fn approval_rules(approval: Option<&str>) -> Vec<Value> {
    let effect = if matches!(approval, Some("never" | "yolo")) {
        "allow"
    } else {
        "ask"
    };
    vec![
        json!({"action":"*","resource":"*","effect":effect}),
        json!({"action":"question","resource":"*","effect":"allow"}),
    ]
}

pub(super) struct OpenCodeMcp {
    base: Url,
    directory: String,
    session: String,
    /// The approval choice on the session; `None` until it is first set.
    approval: Option<Option<String>>,
    authorization: Option<String>,
    known: BTreeSet<String>,
    applied: Option<BTreeMap<String, Value>>,
}

fn sanitize(value: &str) -> String {
    value
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '_' || c == '-' {
                c
            } else {
                '_'
            }
        })
        .collect()
}

fn configs(servers: &[UserMcpServer]) -> Result<BTreeMap<String, Value>, String> {
    let mut result = BTreeMap::new();
    let mut actions = BTreeSet::new();
    for server in servers {
        let action = sanitize(&server.name).to_ascii_lowercase();
        if action.is_empty()
            || matches!(
                action.as_str(),
                "browser" | "crossagents" | "chrome" | "computer_use" | "poracode"
            )
            || !actions.insert(action)
            || server.timeout_ms == 0
            || !server
                .name
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || b"_.-".contains(&c))
            || server.disabled_tools.iter().any(|tool| tool.is_empty())
        {
            return Err("Invalid or conflicting OpenCode MCP configuration.".to_owned());
        }
        let config = match &server.transport {
            UserMcpTransport::Stdio {
                command,
                args,
                env,
                cwd,
            } => {
                let mut argv = vec![command.clone()];
                argv.extend(args.iter().cloned());
                let mut value = json!({"type":"local","command":argv,"timeout":{"execution":server.timeout_ms}});
                if !env.is_empty() {
                    value["environment"] = json!(env);
                }
                if let Some(cwd) = cwd {
                    value["cwd"] = json!(cwd);
                }
                value
            }
            UserMcpTransport::Http { url, headers } | UserMcpTransport::Sse { url, headers } => {
                let mut value =
                    json!({"type":"remote","url":url,"timeout":{"execution":server.timeout_ms}});
                if !headers.is_empty() {
                    value["headers"] = json!(headers);
                }
                value
            }
        };
        result.insert(
            server.name.clone(),
            json!({"config":config, "disabledTools":server.disabled_tools}),
        );
    }
    Ok(result)
}

fn builtin_configs(servers: &[McpServer]) -> Result<BTreeMap<String, Value>, String> {
    let mut builtins = BTreeMap::new();
    for server in servers {
        let (name, url, token) = super::builtin_mcp_http(server)?;
        if builtins.contains_key(name) {
            return Err("Invalid built-in MCP configuration.".to_owned());
        }
        let headers = json!({"Authorization": format!("Bearer {token}")});
        let timeout = super::builtin_mcp_timeout_ms(name);
        builtins.insert(name.to_owned(), json!({
            "config":{"type":"remote","url":url,"headers":headers,"timeout":{"execution":timeout}},
            "disabledTools":[]
        }));
    }
    Ok(builtins)
}

impl OpenCodeMcp {
    pub(super) fn new(
        address: SocketAddr,
        password: Option<&str>,
        directory: &str,
        session: &str,
    ) -> Result<Self, String> {
        if !address.ip().is_loopback() {
            return Err("OpenCode MCP endpoint must be loopback.".to_owned());
        }
        let base = Url::parse(&format!("http://{address}/"))
            .map_err(|_| "Invalid OpenCode MCP endpoint.".to_owned())?;
        Ok(Self {
            base,
            directory: directory.to_owned(),
            session: session.to_owned(),
            approval: None,
            authorization: password
                .map(|p| format!("Basic {}", STANDARD.encode(format!("opencode:{p}")))),
            known: BTreeSet::new(),
            applied: Some(BTreeMap::new()),
        })
    }

    fn request(
        &self,
        deadline: Instant,
        method: &str,
        segments: &[&str],
        body: Option<&Value>,
        missing_ok: bool,
    ) -> Result<(), String> {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return Err("OpenCode MCP synchronization timed out.".to_owned());
        }
        let agent: ureq::Agent = ureq::Agent::config_builder()
            .proxy(None)
            .http_status_as_error(false)
            .max_redirects(0)
            .timeout_global(Some(remaining))
            .build()
            .into();
        let mut url = self.base.clone();
        {
            let mut path = url
                .path_segments_mut()
                .map_err(|_| "Invalid OpenCode MCP endpoint.".to_owned())?;
            path.pop_if_empty();
            for segment in segments {
                path.push(segment);
            }
        }
        url.query_pairs_mut()
            .append_pair("location[directory]", &self.directory);
        let mut builder = ureq::http::Request::builder()
            .method(method)
            .uri(url.as_str());
        if let Some(auth) = &self.authorization {
            builder = builder.header("authorization", auth);
        }
        let response = if let Some(body) = body {
            let bytes =
                serde_json::to_vec(body).map_err(|_| "Invalid OpenCode MCP request.".to_owned())?;
            let req = builder
                .header("content-type", "application/json")
                .body(bytes)
                .map_err(|_| "Invalid OpenCode MCP request.".to_owned())?;
            agent.run(req)
        } else {
            let req = builder
                .body(())
                .map_err(|_| "Invalid OpenCode MCP request.".to_owned())?;
            agent.run(req)
        }
        .map_err(|_| "OpenCode MCP request failed.".to_owned())?;
        let status = response.status().as_u16();
        if status == 204 || (missing_ok && status == 404) {
            Ok(())
        } else {
            Err(format!("OpenCode MCP request failed (HTTP {status})."))
        }
    }

    fn permissions(
        &self,
        deadline: Instant,
        approval: Option<&str>,
        deny_servers: &BTreeSet<String>,
        desired: &BTreeMap<String, Value>,
    ) -> Result<(), String> {
        let mut rules = approval_rules(approval);
        for name in deny_servers {
            rules.push(
                json!({"action":format!("{}_*", sanitize(name)),"resource":"*","effect":"deny"}),
            );
        }
        for (name, config) in desired {
            if let Some(tools) = config["disabledTools"].as_array() {
                for tool in tools.iter().filter_map(Value::as_str) {
                    rules.push(json!({"action":format!("{}_{}", sanitize(name), sanitize(tool)),"resource":"*","effect":"deny"}));
                }
            }
        }
        self.request(
            deadline,
            "PATCH",
            &["api", "session", &self.session],
            Some(&json!({"permissions":rules})),
            false,
        )
    }

    pub(super) fn sync(
        &mut self,
        servers: &[UserMcpServer],
        builtin_servers: &[McpServer],
        approval: Option<&str>,
    ) -> Result<(), String> {
        let mut desired = configs(servers)?;
        desired.extend(builtin_configs(builtin_servers)?);
        let deadline = Instant::now() + Duration::from_secs(15);
        let chosen = Some(approval.map(str::to_owned));
        if self.applied.as_ref() == Some(&desired) {
            // Without servers too: the session's own rules would decide instead.
            if self.approval != chosen {
                self.permissions(deadline, approval, &BTreeSet::new(), &desired)?;
                self.approval = chosen;
            }
            return Ok(());
        }
        let mut affected = self.known.clone();
        affected.extend(desired.keys().cloned());
        self.permissions(deadline, approval, &affected, &BTreeMap::new())?;
        self.known = affected;
        let previous = self.applied.take();
        for name in self
            .known
            .iter()
            .filter(|name| !desired.contains_key(*name))
        {
            self.request(
                deadline,
                "DELETE",
                &["api", "experimental", "mcp", name],
                None,
                true,
            )?;
        }
        for (name, config) in &desired {
            if previous
                .as_ref()
                .and_then(|servers| servers.get(name))
                .is_some_and(|old| old["config"] == config["config"])
            {
                continue;
            }
            self.request(
                deadline,
                "PUT",
                &["api", "experimental", "mcp", name],
                Some(&json!({"config":config["config"]})),
                false,
            )?;
        }
        self.permissions(deadline, approval, &BTreeSet::new(), &desired)?;
        self.known = desired.keys().cloned().collect();
        self.applied = Some(desired);
        self.approval = chosen;
        Ok(())
    }
}
#[cfg(test)]
#[allow(clippy::expect_used)]
mod tests {
    use super::*;
    use std::io::{BufRead, BufReader, Read, Write};
    use std::net::{TcpListener, TcpStream};
    use std::sync::{Arc, Mutex};
    use std::thread::{self, JoinHandle};

    type Request = (String, Value, bool);

    struct Fixture {
        address: SocketAddr,
        requests: Arc<Mutex<Vec<Request>>>,
        thread: Option<JoinHandle<()>>,
    }

    impl Fixture {
        fn new() -> Self {
            let listener = TcpListener::bind("127.0.0.1:0").expect("bind test listener");
            let address = listener.local_addr().expect("read listener address");
            let requests = Arc::new(Mutex::new(Vec::new()));
            let captured = Arc::clone(&requests);
            let thread = thread::spawn(move || {
                let mut failed = false;
                for stream in listener.incoming() {
                    let stream = stream.expect("accept test connection");
                    stream
                        .set_read_timeout(Some(Duration::from_secs(3)))
                        .expect("set read timeout");
                    let mut reader = BufReader::new(stream);
                    let mut line = String::new();
                    reader.read_line(&mut line).expect("read request line");
                    if line.starts_with("GET /stop ") {
                        break;
                    }
                    let mut length = 0;
                    let mut authorized = false;
                    loop {
                        let mut header = String::new();
                        reader.read_line(&mut header).expect("read request header");
                        if header == "\r\n" {
                            break;
                        }
                        let lower = header.to_ascii_lowercase();
                        if let Some(value) = lower.strip_prefix("content-length:") {
                            length = value.trim().parse().expect("parse content length");
                        }
                        if header.split_once(':').is_some_and(|(name, value)| {
                            name.eq_ignore_ascii_case("authorization")
                                && value.trim() == "Basic b3BlbmNvZGU6cGFzcw=="
                        }) {
                            authorized = true;
                        }
                    }
                    let mut body = vec![0; length];
                    reader.read_exact(&mut body).expect("read request body");
                    let body = if body.is_empty() {
                        Value::Null
                    } else {
                        serde_json::from_slice(&body).expect("parse request JSON")
                    };
                    let fail = !failed
                        && (line.starts_with("PUT /api/experimental/mcp/broken?")
                            || (line.starts_with("PUT /api/experimental/mcp/browser?")
                                && body["config"]["headers"]["Authorization"]
                                    == "Bearer fixture-fail-token"));
                    if fail {
                        failed = true;
                    }
                    captured
                        .lock()
                        .expect("lock captured requests")
                        .push((line, body, authorized));
                    let status = if fail {
                        "500 Internal Server Error"
                    } else {
                        "204 No Content"
                    };
                    write!(
                        reader.get_mut(),
                        "HTTP/1.1 {status}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                    )
                    .expect("write response");
                }
            });
            Self {
                address,
                requests,
                thread: Some(thread),
            }
        }

        fn snapshot(&self) -> Vec<Request> {
            self.requests.lock().expect("lock request snapshot").clone()
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            if let Ok(mut stream) = TcpStream::connect(self.address) {
                let _ = stream.write_all(b"GET /stop HTTP/1.1\r\n\r\n");
            }
            if let Some(thread) = self.thread.take() {
                let _ = thread.join();
            }
        }
    }

    fn server(name: &str, disabled: &[&str]) -> UserMcpServer {
        UserMcpServer {
            id: name.to_owned(),
            name: name.to_owned(),
            timeout_ms: 30_000,
            disabled_tools: disabled.iter().map(|s| (*s).to_owned()).collect(),
            approval_mode: None,
            transport: UserMcpTransport::Http {
                url: "http://127.0.0.1:1/mcp".to_owned(),
                headers: BTreeMap::from([("Authorization".to_owned(), "test-secret".to_owned())]),
            },
        }
    }

    #[test]
    fn the_approval_choice_is_set_without_any_server() {
        let fixture = Fixture::new();
        let mut mcp = OpenCodeMcp::new(fixture.address, Some("pass"), "/project", "session")
            .expect("create MCP manager");
        for (approval, sent, effect) in [
            (Some("on-request"), 1, "ask"),
            (Some("on-request"), 1, "ask"),
            (Some("yolo"), 2, "allow"),
            (None, 3, "ask"),
        ] {
            mcp.sync(&[], &[], approval).expect("sync");
            let requests = fixture.snapshot();
            assert_eq!(requests.len(), sent, "{approval:?}");
            assert_eq!(requests[sent - 1].1["permissions"][0]["effect"], effect);
        }
    }

    #[test]
    fn scoped_sync_restricts_before_install_and_recovers_partial_failure() {
        let fixture = Fixture::new();
        let mut mcp = OpenCodeMcp::new(
            fixture.address,
            Some("pass"),
            "/project with spaces",
            "session",
        )
        .expect("create MCP manager");
        let first = server("alpha", &["write"]);
        mcp.sync(std::slice::from_ref(&first), &[], None)
            .expect("install initial server");
        let requests = fixture.snapshot();
        assert_eq!(requests.len(), 3);
        assert!(requests.iter().all(|(line, _, auth)| *auth
            && line.contains("location%5Bdirectory%5D=%2Fproject+with+spaces")));
        assert!(requests[0].0.starts_with("PATCH /api/session/session?"));
        assert_eq!(requests[0].1["permissions"][2]["action"], "alpha_*");
        assert!(
            requests[1]
                .0
                .starts_with("PUT /api/experimental/mcp/alpha?")
        );
        assert_eq!(
            requests[1].1["config"]["headers"]["Authorization"],
            "test-secret"
        );
        assert_eq!(requests[2].1["permissions"][2]["action"], "alpha_write");
        assert_eq!(requests[2].1["permissions"][2]["effect"], "deny");
        mcp.sync(std::slice::from_ref(&first), &[], None)
            .expect("repeat unchanged server");
        assert_eq!(fixture.snapshot().len(), 3);
        let restricted = server("alpha", &["delete"]);
        mcp.sync(std::slice::from_ref(&restricted), &[], Some("never"))
            .expect("update tool restrictions");
        let requests = fixture.snapshot();
        assert_eq!(requests.len(), 5);
        assert_eq!(requests[4].1["permissions"][0]["effect"], "allow");
        assert_eq!(requests[4].1["permissions"][2]["action"], "alpha_delete");
        assert!(mcp.sync(&[server("broken", &[])], &[], None).is_err());
        let requests = fixture.snapshot();
        assert_eq!(requests.len(), 8);
        assert!(
            requests[6]
                .0
                .starts_with("DELETE /api/experimental/mcp/alpha?")
        );
        assert!(
            requests[7]
                .0
                .starts_with("PUT /api/experimental/mcp/broken?")
        );
        mcp.sync(&[], &[], None).expect("clear servers");
        let requests = fixture.snapshot();
        assert_eq!(requests.len(), 12);
        assert!(
            requests[9]
                .0
                .starts_with("DELETE /api/experimental/mcp/alpha?")
        );
        assert!(
            requests[10]
                .0
                .starts_with("DELETE /api/experimental/mcp/broken?")
        );
        assert_eq!(
            requests[11].1["permissions"]
                .as_array()
                .expect("read permissions array")
                .len(),
            2
        );
    }

    #[test]
    fn builtins_are_scoped_and_survive_user_reload() {
        let fixture = Fixture::new();
        let builtins: Vec<_> = [
            ("computer_use", 1234, "fixture-computer-token"),
            ("browser", 1235, "fixture-browser-token"),
            ("chrome", 1236, "fixture-chrome-token"),
        ]
        .into_iter()
        .map(|(name, port, token)| McpServer::Http {
            name: name.to_owned(),
            url: format!("http://127.0.0.1:{port}/mcp"),
            headers: vec![super::super::HttpHeader {
                name: "Authorization".to_owned(),
                value: format!("Bearer {token}"),
            }],
        })
        .collect();
        let mut mcp = OpenCodeMcp::new(fixture.address, Some("pass"), "/project", "session")
            .expect("create MCP manager");
        mcp.sync(&[], &builtins, None).expect("install builtin");
        mcp.sync(&[server("alpha", &[])], &builtins, None)
            .expect("add user server");
        mcp.sync(&[], &builtins, None).expect("remove user server");
        let requests = fixture.snapshot();
        for (name, port, token) in [
            ("computer_use", 1234, "fixture-computer-token"),
            ("browser", 1235, "fixture-browser-token"),
            ("chrome", 1236, "fixture-chrome-token"),
        ] {
            let builtin_requests: Vec<_> = requests
                .iter()
                .filter(|(line, _, _)| line.contains(&format!("/api/experimental/mcp/{name}?")))
                .collect();
            assert_eq!(builtin_requests.len(), 1);
            assert!(builtin_requests[0].0.starts_with("PUT "));
            assert_eq!(
                builtin_requests[0].1["config"]["url"],
                format!("http://127.0.0.1:{port}/mcp")
            );
            assert_eq!(
                builtin_requests[0].1["config"]["headers"]["Authorization"],
                format!("Bearer {token}")
            );
            assert!(requests.iter().all(|(line, _, _)| !line.contains(token)));
        }
        assert!(requests.iter().all(|(_, _, auth)| *auth));
        assert!(configs(&[server("computer_use", &[])]).is_err());
        assert!(configs(&[server("browser", &[])]).is_err());
        assert!(configs(&[server("chrome", &[])]).is_err());
        assert!(
            mcp.sync(&[], &[builtins[0].clone(), builtins[0].clone()], None)
                .is_err()
        );
    }

    #[test]
    fn opencode_waits_for_slow_app_controls_calls() {
        let server = McpServer::Http {
            name: "poracode".to_owned(),
            url: "http://127.0.0.1:1234/mcp".to_owned(),
            headers: vec![super::super::HttpHeader {
                name: "Authorization".to_owned(),
                value: "Bearer fixture".to_owned(),
            }],
        };
        let configs = builtin_configs(&[server]).expect("configs");
        assert_eq!(
            configs["poracode"]["config"]["timeout"]["execution"],
            1_860_000
        );
    }

    #[test]
    fn builtin_rotation_removal_and_failed_update_recover() {
        let fixture = Fixture::new();
        let builtin = |name: &str, port: u16, token: &str| McpServer::Http {
            name: name.to_owned(),
            url: format!("http://127.0.0.1:{port}/mcp"),
            headers: vec![super::super::HttpHeader {
                name: "Authorization".to_owned(),
                value: format!("Bearer {token}"),
            }],
        };
        let mut mcp = OpenCodeMcp::new(fixture.address, Some("pass"), "/project", "session")
            .expect("create MCP manager");
        let chrome = builtin("chrome", 1236, "chrome-token");
        mcp.sync(
            &[],
            &[builtin("browser", 1235, "old-token"), chrome.clone()],
            None,
        )
        .expect("install builtins");
        assert!(
            mcp.sync(
                &[],
                &[
                    builtin("browser", 1235, "fixture-fail-token"),
                    chrome.clone()
                ],
                None
            )
            .is_err()
        );
        mcp.sync(&[], &[builtin("browser", 1235, "new-token"), chrome], None)
            .expect("recover rotation");
        mcp.sync(&[], &[builtin("browser", 1235, "new-token")], None)
            .expect("remove chrome");
        let requests = fixture.snapshot();
        let browser_tokens: Vec<_> = requests
            .iter()
            .filter(|(line, _, _)| line.starts_with("PUT /api/experimental/mcp/browser?"))
            .map(|(_, body, _)| {
                body["config"]["headers"]["Authorization"]
                    .as_str()
                    .expect("token")
            })
            .collect();
        assert_eq!(
            browser_tokens,
            [
                "Bearer old-token",
                "Bearer fixture-fail-token",
                "Bearer new-token"
            ]
        );
        assert!(
            requests
                .iter()
                .any(|(line, _, _)| line.starts_with("DELETE /api/experimental/mcp/chrome?"))
        );
        assert!(requests.iter().all(|(line, _, _)| !line.contains("token")));
        let count = requests.len();
        mcp.sync(&[], &[builtin("browser", 1235, "new-token")], None)
            .expect("unchanged");
        assert_eq!(fixture.snapshot().len(), count);
    }

    #[test]
    fn rejects_conflicting_names_and_non_loopback_endpoints() {
        assert!(
            OpenCodeMcp::new(
                "192.0.2.1:1234"
                    .parse()
                    .expect("parse non-loopback address"),
                None,
                "/",
                "s",
            )
            .is_err()
        );
        assert!(configs(&[server("computer.use", &[])]).is_err());
        assert!(configs(&[server("a.b", &[]), server("a_b", &[])]).is_err());
    }

    #[test]
    fn a_slow_server_may_use_the_whole_sync_budget() {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind");
        let address = listener.local_addr().expect("address");
        let server = thread::spawn(move || {
            let (mut stream, _) = listener.accept().expect("accept");
            let mut line = String::new();
            let mut reader = BufReader::new(&stream);
            while reader.read_line(&mut line).expect("read") > 2 {
                line.clear();
            }
            thread::sleep(Duration::from_millis(3_300));
            stream
                .write_all(b"HTTP/1.1 204 No Content\r\nConnection: close\r\n\r\n")
                .expect("reply");
        });
        let mcp = OpenCodeMcp::new(address, None, "C:/work", "ses_1").expect("client");
        mcp.request(
            Instant::now() + Duration::from_secs(15),
            "DELETE",
            &["api", "experimental", "mcp", "slow"],
            None,
            true,
        )
        .expect("a reply after three seconds still counts");
        server.join().expect("server");
    }
}
