#![allow(clippy::expect_used, clippy::unwrap_used)]

use std::fs;

use super::*;

type Request = (String, HashMap<String, String>, String);
type Reply = dyn Fn(&str) -> (u16, Value) + Send + Sync;

/// An MCP server and its authorization server on loopback.
struct Server {
    base: String,
    requests: Arc<Mutex<Vec<Request>>>,
}

impl Server {
    /// `routes` maps a path, without its query, to a reply for that base URL.
    fn start(routes: impl FnOnce(&str) -> Vec<(&'static str, Box<Reply>)>) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let routes = routes(&base);
        let requests = Arc::new(Mutex::new(Vec::<Request>::new()));
        let seen = Arc::clone(&requests);
        // Lives until the test process ends.
        thread::spawn(move || {
            for stream in listener.incoming() {
                let Ok(mut stream) = stream else { break };
                let mut reader = BufReader::new(&stream);
                let mut line = String::new();
                reader.read_line(&mut line).unwrap();
                let target = line.split_whitespace().nth(1).unwrap_or("/").to_owned();
                let mut headers = HashMap::new();
                loop {
                    line.clear();
                    if reader.read_line(&mut line).unwrap() == 0 || line == "\r\n" {
                        break;
                    }
                    if let Some((name, value)) = line.split_once(':') {
                        headers.insert(name.to_lowercase(), value.trim().to_owned());
                    }
                }
                let length = headers
                    .get("content-length")
                    .and_then(|value| value.parse().ok())
                    .unwrap_or(0);
                let mut body = vec![0; length];
                reader.read_exact(&mut body).unwrap();
                let body = String::from_utf8(body).unwrap();
                let path = target.split('?').next().unwrap_or("/");
                let (status, reply) = routes
                    .iter()
                    .find(|(route, _)| *route == path)
                    .map_or((404, json!({})), |(_, reply)| reply(&body));
                seen.lock().unwrap().push((target.clone(), headers, body));
                let reply = reply.to_string();
                let _ = write!(
                    stream,
                    "HTTP/1.1 {status} OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{reply}",
                    reply.len()
                );
            }
        });
        Self { base, requests }
    }

    fn bodies(&self, path: &str) -> Vec<String> {
        self.requests
            .lock()
            .unwrap()
            .iter()
            .filter(|(target, ..)| target == path)
            .map(|(_, _, body)| body.clone())
            .collect()
    }

    fn mcp_url(&self) -> String {
        format!("{}/mcp", self.base)
    }

    fn server(&self) -> Value {
        json!({"id": "srv", "name": "demo",
            "transport": {"type": "http", "url": self.mcp_url(), "headers": {}}})
    }
}

fn reply(status: u16, body: Value) -> Box<Reply> {
    Box::new(move |_| (status, body.clone()))
}

fn metadata(issuer: &str) -> Value {
    json!({
        "issuer": issuer,
        "authorization_endpoint": format!("{issuer}/authorize"),
        "token_endpoint": format!("{issuer}/token"),
        "registration_endpoint": format!("{issuer}/register"),
        "response_types_supported": ["code"],
        "code_challenge_methods_supported": ["S256"],
        "scopes_supported": ["read", "offline_access"],
        "authorization_response_iss_parameter_supported": true,
    })
}

/// A server whose authorization server answers token requests with `token`.
fn standard(token: (u16, Value)) -> Server {
    Server::start(|base| {
        let issuer = format!("{base}/auth");
        vec![
            (
                "/.well-known/oauth-protected-resource/mcp",
                reply(
                    200,
                    json!({"resource": format!("{base}/mcp"),
                        "authorization_servers": [issuer], "scopes_supported": ["read"]}),
                ),
            ),
            (
                "/.well-known/oauth-authorization-server/auth",
                reply(200, metadata(&issuer)),
            ),
            (
                "/auth/register",
                reply(201, json!({"client_id": "registered"})),
            ),
            ("/auth/token", reply(token.0, token.1)),
        ]
    })
}

struct Started {
    flow_id: String,
    query: HashMap<String, String>,
    port: u64,
}

fn begin(service: &McpService, server: &Server) -> Started {
    let begun = service
        .dispatch("beginMcpServerOauth", &json!({"server": server.server()}))
        .unwrap();
    assert_eq!(begun["status"], "redirect", "{begun}");
    let url = Url::parse(begun["authorizationUrl"].as_str().unwrap()).unwrap();
    Started {
        flow_id: begun["flowId"].as_str().unwrap().to_owned(),
        query: url.query_pairs().into_owned().collect(),
        port: begun["port"].as_u64().unwrap(),
    }
}

fn redirect(started: &Started, query: &str) -> u16 {
    let url = format!("http://127.0.0.1:{}/callback?{query}", started.port);
    let agent: ureq::Agent = ureq::Agent::config_builder()
        .proxy(None)
        .http_status_as_error(false)
        .build()
        .into();
    agent.get(&url).call().unwrap().status().as_u16()
}

fn finish(service: &McpService, started: &Started) -> Value {
    service
        .dispatch("waitMcpServerOauth", &json!({"flowId": started.flow_id}))
        .unwrap()
}

fn signed_in(service: &McpService) -> Value {
    service.dispatch("getMcpOauthStatus", &json!({})).unwrap()["authenticatedUrls"].clone()
}

fn form(body: &str) -> HashMap<String, String> {
    form_urlencoded::parse(body.as_bytes())
        .into_owned()
        .collect()
}

#[test]
fn sign_in_discovers_registers_and_exchanges_with_pkce() {
    let (_dir, service) = test_service();
    let server = standard((
        200,
        json!({"access_token": "access-1", "refresh_token": "refresh-1",
            "expires_in": 3600, "token_type": "Bearer"}),
    ));
    let issuer = format!("{}/auth", server.base);
    let started = begin(&service, &server);
    let query = &started.query;
    assert_eq!(query["client_id"], "registered");
    assert_eq!(query["resource"], server.mcp_url());
    assert_eq!(query["scope"], "read offline_access");
    assert_eq!(query["prompt"], "consent");
    assert_eq!(query["code_challenge_method"], "S256");
    let registration: Value = serde_json::from_str(&server.bodies("/auth/register")[0]).unwrap();
    assert_eq!(registration["token_endpoint_auth_method"], "none");
    assert_eq!(
        registration["redirect_uris"],
        json!([query["redirect_uri"]])
    );

    // A request that is not this flow's redirect does not end the flow.
    assert_eq!(redirect(&started, "code=stolen&state=other"), 400);
    let iss: String = form_urlencoded::byte_serialize(issuer.as_bytes()).collect();
    assert_eq!(
        redirect(
            &started,
            &format!("code=the-code&state={}&iss={iss}", query["state"])
        ),
        200
    );
    assert_eq!(finish(&service, &started)["status"], "authorized");

    let token = form(&server.bodies("/auth/token")[0]);
    assert_eq!(token["code"], "the-code");
    assert_eq!(token["client_id"], "registered");
    assert_eq!(token["resource"], server.mcp_url());
    assert_eq!(
        pkce_s256_challenge(&token["code_verifier"]),
        query["code_challenge"]
    );
    assert_eq!(signed_in(&service), json!([server.mcp_url()]));
    let entry = service
        .read_oauth_store()
        .get(&server.mcp_url())
        .cloned()
        .unwrap();
    assert_eq!(entry.access_token, "access-1");
    assert_eq!(entry.issuer.as_deref(), Some(issuer.as_str()));

    let again = service.begin_oauth_for_credential(&server.server(), None);
    assert_eq!(again["status"], "authorized");
    service
        .dispatch("clearMcpServerOauth", &json!({"url": server.mcp_url()}))
        .unwrap();
    assert_eq!(signed_in(&service), json!([]));
}

#[test]
fn a_redirect_signs_in_even_when_nothing_waits_for_it() {
    let (_dir, service) = test_service();
    let server = standard((
        200,
        json!({"access_token": "access-1", "token_type": "Bearer"}),
    ));
    let started = begin(&service, &server);
    let iss: String =
        form_urlencoded::byte_serialize(format!("{}/auth", server.base).as_bytes()).collect();
    let state = &started.query["state"];
    assert_eq!(
        redirect(&started, &format!("code=the-code&state={state}&iss={iss}")),
        200
    );

    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
    while signed_in(&service) == json!([]) && std::time::Instant::now() < deadline {
        std::thread::sleep(std::time::Duration::from_millis(20));
    }
    assert_eq!(signed_in(&service), json!([server.mcp_url()]));
    // A later wait reports the same result without spending the code again.
    assert_eq!(finish(&service, &started)["status"], "authorized");
    assert_eq!(server.bodies("/auth/token").len(), 1);
}

#[test]
fn a_failed_exchange_saves_no_token_and_keeps_the_registration() {
    let (_dir, service) = test_service();
    // No metadata at all: the default endpoints on the server's origin.
    let server = Server::start(|_| {
        vec![
            ("/register", reply(201, json!({"client_id": "default"}))),
            (
                "/token",
                Box::new(|body: &str| {
                    let error = if body.contains("code=unknown") {
                        "invalid_client"
                    } else {
                        "invalid_grant"
                    };
                    (400_u16, json!({"error": error}))
                }) as Box<Reply>,
            ),
        ]
    });
    for code in ["first", "unknown", "last"] {
        let started = begin(&service, &server);
        assert!(!started.query.contains_key("resource"));
        redirect(
            &started,
            &format!("code={code}&state={}", started.query["state"]),
        );
        assert_eq!(finish(&service, &started)["status"], "error");
        assert_eq!(signed_in(&service), json!([]));
        assert!(
            service
                .valid_tokens_for_keys(&[&server.mcp_url()])
                .is_empty()
        );
    }
    // Registered again only after the server rejected the client.
    assert_eq!(server.bodies("/register").len(), 2);
}

#[test]
fn a_redirect_from_another_issuer_is_refused_without_its_message() {
    let (_dir, service) = test_service();
    let server = standard((200, json!({"access_token": "never"})));
    for issuer in ["&iss=https%3A%2F%2Fother.example", ""] {
        let started = begin(&service, &server);
        redirect(
            &started,
            &format!(
                "error=denied&error_description=Open+this+page&state={}{issuer}",
                started.query["state"]
            ),
        );
        let result = finish(&service, &started);
        assert_eq!(
            result["message"],
            "The sign-in response did not match the expected authorization server."
        );
    }
    assert!(server.bodies("/auth/token").is_empty());
}

#[test]
fn metadata_that_cannot_be_trusted_stops_before_a_browser_opens() {
    let (_dir, service) = test_service();
    let refusal = |resource: &str, document: fn(&str) -> Value| {
        let resource = resource.to_owned();
        let server = Server::start(move |base| {
            vec![
                (
                    "/.well-known/oauth-protected-resource/mcp",
                    reply(200, json!({"resource": resource.replace("{base}", base)})),
                ),
                (
                    "/.well-known/oauth-authorization-server",
                    reply(200, document(base)),
                ),
                ("/register", reply(201, json!({"client_id": "x"}))),
            ]
        });
        let begun = service.begin_oauth_for_credential(&server.server(), None);
        assert_eq!(begun["status"], "error", "{begun}");
        begun["message"].as_str().unwrap().to_owned()
    };
    assert!(refusal("https://elsewhere.example/mcp", metadata).contains("different server"));
    assert!(
        refusal("{base}/mcp", |_| metadata("https://impostor.example"))
            .contains("different issuer")
    );
    let without_registration = |base: &str| {
        let mut document = metadata(base);
        document
            .as_object_mut()
            .unwrap()
            .remove("registration_endpoint");
        document
    };
    assert!(refusal("{base}/mcp", without_registration).contains("dynamic client registration"));
}

#[test]
fn codes_saved_as_tokens_by_older_builds_are_not_sign_ins() {
    let (_dir, service) = test_service();
    let seal = |value: Value| service.secrets.seal(&value.to_string()).unwrap();
    let document = json!({"version": 1, "servers": {
        "https://plain.example/mcp": {"accessToken": "auth-code", "savedAtMs": 1},
        "https://sealed.example/mcp": {
            "tokens": seal(json!({"access_token": "auth-code"})), "tokensSavedAt": 1},
        "https://node.example/mcp": {
            "tokens": seal(json!({"access_token": "real", "token_type": "Bearer"})),
            "clientInformation": seal(json!({"client_id": "dcr"})), "tokensSavedAt": 1},
    }});
    fs::write(
        service.base_dir.join(oauth_store::FILE_NAME),
        document.to_string(),
    )
    .unwrap();
    assert_eq!(signed_in(&service), json!(["https://node.example/mcp"]));
    let tokens = service.valid_tokens_for_keys(&[
        "https://plain.example/mcp",
        "https://sealed.example/mcp",
        "https://node.example/mcp",
    ]);
    assert_eq!(
        tokens,
        HashMap::from([("https://node.example/mcp".to_owned(), "real".to_owned())])
    );
}

#[test]
fn an_older_sign_in_refreshes_only_at_its_own_authorization_server() {
    let (_dir, service) = test_service();
    let server = standard((200, json!({"access_token": "fresh", "expires_in": 3600})));
    let save = |issuer: String| {
        service
            .save_oauth_entry(
                &server.mcp_url(),
                TokenEntry {
                    access_token: "stale".into(),
                    refresh_token: Some("refresh".into()),
                    client_id: Some("dcr".into()),
                    issuer: Some(issuer),
                    expires_at_ms: Some(1),
                    ..TokenEntry::default()
                },
            )
            .unwrap();
    };
    save("https://moved.example".to_owned());
    assert_eq!(signed_in(&service), json!([server.mcp_url()]));
    assert!(
        service
            .valid_tokens_for_keys(&[&server.mcp_url()])
            .is_empty()
    );
    assert!(server.bodies("/auth/token").is_empty());

    save(format!("{}/auth", server.base));
    assert_eq!(
        service.valid_tokens_for_keys(&[&server.mcp_url()])[&server.mcp_url()],
        "fresh"
    );
    let sent = form(&server.bodies("/auth/token")[0]);
    assert_eq!(sent["grant_type"], "refresh_token");
    assert_eq!(sent["refresh_token"], "refresh");
    assert_eq!(sent["resource"], server.mcp_url());
}
