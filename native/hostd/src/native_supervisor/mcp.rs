//! Native MCP service (`McpService`) for `poracode-hostd`.
//!
//! Replaces `McpProbeService`, `ExternalMcpDiscoveryService`, `McpOAuthService`,
//! `McpAuthenticationService`, `McpAppsService`, and `NativeMcpSetupCoordinator`.

use std::collections::{BTreeMap, HashMap};
use std::env;
use std::fs;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{Shutdown, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, Weak, mpsc};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use base64::Engine as _;
use poracode_forge_http::tls_config;
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use url::Url;
use uuid::Uuid;

use crate::db::EmbeddedDb;
use crate::events::EventBus;

const MAX_CONFIG_BYTES: usize = 4 * 1024 * 1024;
mod oauth_store;
use crate::secret_keyring::SecretKeyring;
use oauth_store::{OAuthStore, TokenEntry};

const DEFAULT_MCP_TIMEOUT_MS: u64 = 30_000;
const OAUTH_FLOW_TIMEOUT_SECS: u64 = 300;
const MAX_ACTIVE_AUTH_OPS: usize = 8;

const HANDLED_METHODS: &[&str] = &[
    "probeMcpServer",
    "discoverExternalMcpServers",
    "beginMcpServerOauth",
    "waitMcpServerOauth",
    "clearMcpServerOauth",
    "getMcpOauthStatus",
    "controlMcpAuthentication",
    "controlMcpApp",
    "getNativeMcpSetup",
    "applyNativeMcpSetup",
];

struct ActiveOAuthFlow {
    flow_id: String,
    server_url: String,
    credential_key: String,
    state: String,
    code_verifier: String,
    port: u16,
    token_endpoint: Option<String>,
    client_id: Option<String>,
    shutdown: Arc<AtomicBool>,
    callback_rx: Mutex<Option<mpsc::Receiver<Result<String, String>>>>,
    listener_thread: Mutex<Option<JoinHandle<()>>>,
}

impl ActiveOAuthFlow {
    fn cancel(&self) {
        self.shutdown.store(true, Ordering::Release);
        // Wake blocking accept() on the loopback listener.
        let _ = TcpStream::connect(("127.0.0.1", self.port));
    }
}

#[derive(Clone, Debug)]
struct AuthOpReceipt {
    target: Value,
    authorization: Value,
    cancelled: bool,
}

struct ActiveAuthOp {
    target: Value,
    cancelled: Arc<AtomicBool>,
    flow_id: Option<String>,
}

#[derive(Clone, Debug)]
pub struct McpAppSession {
    pub session_id: String,
    pub thread_id: String,
    pub server_name: String,
    pub apps: HashMap<String, String>,
    pub tools: Vec<Value>,
    pub resources: HashMap<String, Value>,
    pub model_context: HashMap<String, Value>,
    pub cancelled_requests: Vec<String>,
}

#[derive(Default)]
struct McpAppSessionStore {
    sessions: HashMap<String, McpAppSession>,
}

struct NativeMcpSetupSpec {
    agent_kind: &'static str,
    rel_config_path: &'static [&'static str],
    container_key: &'static str,
}

const NATIVE_MCP_SETUP_SPECS: &[NativeMcpSetupSpec] = &[
    NativeMcpSetupSpec {
        agent_kind: "claude",
        rel_config_path: &[".claude.json"],
        container_key: "mcpServers",
    },
    NativeMcpSetupSpec {
        agent_kind: "gemini",
        rel_config_path: &[".gemini", "settings.json"],
        container_key: "mcpServers",
    },
    NativeMcpSetupSpec {
        agent_kind: "cursor",
        rel_config_path: &[".cursor", "mcp.json"],
        container_key: "mcpServers",
    },
    NativeMcpSetupSpec {
        agent_kind: "opencode",
        rel_config_path: &[".config", "opencode", "opencode.json"],
        container_key: "mcp",
    },
];

pub struct McpService {
    base_dir: PathBuf,
    secrets: Arc<SecretKeyring>,
    db: Arc<EmbeddedDb>,
    settings: Option<Arc<crate::settings_authority::SettingsAuthority>>,
    events: Arc<EventBus>,
    http_agent: ureq::Agent,
    oauth_flows: Mutex<HashMap<String, Arc<ActiveOAuthFlow>>>,
    oauth_by_key: Mutex<HashMap<String, String>>,
    oauth_store_lock: Mutex<()>,
    oauth_refresh: Mutex<HashMap<String, Weak<Mutex<Option<bool>>>>>,
    auth_active: Mutex<HashMap<String, ActiveAuthOp>>,
    auth_completed: Mutex<HashMap<String, AuthOpReceipt>>,
    app_sessions: Mutex<McpAppSessionStore>,
    shutdown: Arc<AtomicBool>,
}

impl McpService {
    pub fn new(base_dir: PathBuf, db: Arc<EmbeddedDb>, events: Arc<EventBus>) -> Self {
        let http_agent = match tls_config() {
            Ok(tls) => ureq::Agent::config_builder()
                .http_status_as_error(false)
                .max_redirects(2)
                .max_idle_connections(0)
                .tls_config(tls)
                .timeout_global(Some(Duration::from_secs(15)))
                .build()
                .into(),
            Err(_) => ureq::Agent::config_builder()
                .http_status_as_error(false)
                .timeout_global(Some(Duration::from_secs(15)))
                .build()
                .into(),
        };
        Self {
            secrets: SecretKeyring::for_root(&base_dir),
            base_dir,
            db,
            settings: None,
            events,
            http_agent,
            oauth_flows: Mutex::new(HashMap::new()),
            oauth_by_key: Mutex::new(HashMap::new()),
            oauth_store_lock: Mutex::new(()),
            oauth_refresh: Mutex::new(HashMap::new()),
            auth_active: Mutex::new(HashMap::new()),
            auth_completed: Mutex::new(HashMap::new()),
            app_sessions: Mutex::new(McpAppSessionStore::default()),
            shutdown: Arc::new(AtomicBool::new(false)),
        }
    }

    pub fn handles_method(&self, method: &str) -> bool {
        HANDLED_METHODS.contains(&method)
    }

    pub fn clean_shutdown(&self) {
        self.shutdown.store(true, Ordering::Release);
        if let Ok(mut flows) = self.oauth_flows.lock() {
            for (_, flow) in flows.drain() {
                flow.cancel();
            }
        }
        if let Ok(mut by_key) = self.oauth_by_key.lock() {
            by_key.clear();
        }
        if let Ok(mut active) = self.auth_active.lock() {
            for (_, op) in active.drain() {
                op.cancelled.store(true, Ordering::Release);
            }
        }
        if let Ok(mut apps) = self.app_sessions.lock() {
            apps.sessions.clear();
        }
    }

    pub fn dispatch(&self, method: &str, params: &Value) -> Result<Value, String> {
        match method {
            "probeMcpServer" => self.probe_mcp_server(params),
            "discoverExternalMcpServers" => self.discover_external_mcp_servers(params),
            "beginMcpServerOauth" => self.begin_mcp_server_oauth(params),
            "waitMcpServerOauth" => self.wait_mcp_server_oauth(params),
            "clearMcpServerOauth" => self.clear_mcp_server_oauth(params),
            "getMcpOauthStatus" => self.get_mcp_oauth_status(params),
            "controlMcpAuthentication" => self.control_mcp_authentication(params),
            "controlMcpApp" => self.control_mcp_app(params),
            "getNativeMcpSetup" => self.get_native_mcp_setup(params),
            "applyNativeMcpSetup" => self.apply_native_mcp_setup(params),
            _ => Err(format!("Unsupported MCP method: {method}")),
        }
    }

    // ── MCP Probe ──────────────────────────────────────────────────────

    fn probe_mcp_server(&self, params: &Value) -> Result<Value, String> {
        let server = params
            .get("server")
            .ok_or_else(|| "server is required".to_owned())?;
        let loc = params.get("projectLocation");
        let is_wsl = loc.and_then(|l| l["kind"].as_str()) == Some("wsl");
        let environment = json!({
            "runtime": if is_wsl { "wsl" } else { "host" },
            "projectScoped": loc.is_some_and(|l| !l.is_null()),
        });
        let timeout_ms = server["timeoutMs"]
            .as_u64()
            .unwrap_or(DEFAULT_MCP_TIMEOUT_MS)
            .clamp(500, 120_000);

        let mut server_val = server.clone();
        self.open_transport_secrets(&mut server_val["transport"])?;
        if let Some(loc_val) = loc
            && server_val["transport"]["type"].as_str() == Some("stdio")
            && server_val["transport"]["cwd"].as_str().is_none()
        {
            let cwd = if is_wsl {
                loc_val["linuxPath"].as_str()
            } else {
                loc_val["path"].as_str()
            };
            if let Some(c) = cwd
                && let Some(t) = server_val["transport"].as_object_mut()
            {
                t.insert("cwd".into(), json!(c));
            }
        }

        // Attach stored OAuth bearer token if HTTP/SSE without explicit Authorization header
        if matches!(
            server_val["transport"]["type"].as_str(),
            Some("http" | "sse")
        ) && let Some(url) = server_val["transport"]["url"].as_str().map(str::to_owned)
        {
            let has_auth = server_val["transport"]["headers"]
                .as_object()
                .is_some_and(|h| h.keys().any(|k| k.eq_ignore_ascii_case("authorization")));
            if !has_auth && let Some(token) = self.valid_token_for_key(&url) {
                if server_val["transport"]["headers"].as_object().is_none()
                    && let Some(t) = server_val["transport"].as_object_mut()
                {
                    t.insert("headers".into(), json!({}));
                }
                if let Some(h) = server_val["transport"]["headers"].as_object_mut() {
                    h.insert("Authorization".into(), json!(format!("Bearer {token}")));
                }
            }
        }

        // Prefer staged `poracode-mcp-relay --probe` binary when available
        if let Ok(relay_bin) = launch_relay_path() {
            let input = json!({
                "server": server_val,
                "environment": environment,
            })
            .to_string();
            if let Ok(res) =
                run_relay_probe(Path::new(&relay_bin), &input, timeout_ms, &environment)
            {
                return Ok(res);
            }
        }

        // Direct native probe fallback (HTTP or stdio JSON-RPC initialize)
        let started = Instant::now();
        let transport_type = server_val["transport"]["type"].as_str().unwrap_or("stdio");
        match transport_type {
            "http" | "sse" => {
                let url = server_val["transport"]["url"]
                    .as_str()
                    .ok_or_else(|| "MCP transport url is required".to_owned())?;
                self.probe_http_server(
                    url,
                    &server_val["transport"]["headers"],
                    started,
                    &environment,
                )
            }
            "stdio" => {
                let command = server_val["transport"]["command"]
                    .as_str()
                    .ok_or_else(|| "MCP stdio command is required".to_owned())?;
                let args: Vec<String> = server_val["transport"]["args"]
                    .as_array()
                    .map(|a| {
                        a.iter()
                            .filter_map(|v| v.as_str().map(str::to_owned))
                            .collect()
                    })
                    .unwrap_or_default();
                let cwd = server_val["transport"]["cwd"].as_str();
                let env_map: BTreeMap<String, String> = server_val["transport"]["env"]
                    .as_object()
                    .map(|m| {
                        m.iter()
                            .filter_map(|(k, v)| v.as_str().map(|s| (k.clone(), s.to_owned())))
                            .collect()
                    })
                    .unwrap_or_default();
                probe_stdio_server(
                    command,
                    &args,
                    cwd,
                    &env_map,
                    timeout_ms,
                    started,
                    &environment,
                )
            }
            _ => Ok(unavailable_probe(
                "invalid-config",
                "Unsupported MCP transport type.",
                None,
                started.elapsed().as_millis() as u64,
                &environment,
            )),
        }
    }

    fn probe_http_server(
        &self,
        url: &str,
        headers_val: &Value,
        started: Instant,
        environment: &Value,
    ) -> Result<Value, String> {
        let init_req = json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": {
                "protocolVersion": "2024-11-05",
                "capabilities": {},
                "clientInfo": { "name": "poracode", "version": env!("CARGO_PKG_VERSION") }
            }
        });
        let body_bytes = serde_json::to_vec(&init_req).map_err(|e| e.to_string())?;
        let mut req = ureq::http::Request::builder()
            .method("POST")
            .uri(url)
            .header("Content-Type", "application/json")
            .header("Accept", "application/json, text/event-stream");
        if let Some(obj) = headers_val.as_object() {
            for (k, v) in obj {
                if let Some(s) = v.as_str() {
                    req = req.header(k.as_str(), s);
                }
            }
        }
        let message = req.body(body_bytes).map_err(|e| e.to_string())?;
        let response = match self.http_agent.run(message) {
            Ok(resp) => resp,
            Err(_) => {
                return Ok(unavailable_probe(
                    "connection-failed",
                    "Could not connect to MCP server.",
                    None,
                    started.elapsed().as_millis() as u64,
                    environment,
                ));
            }
        };
        let status = response.status().as_u16();
        let latency = started.elapsed().as_millis() as u64;
        if status == 401 || status == 403 {
            let www_auth = response
                .headers()
                .get("www-authenticate")
                .and_then(|v| v.to_str().ok())
                .unwrap_or("")
                .to_ascii_lowercase();
            let auth_scheme = if www_auth.contains("bearer") || www_auth.contains("oauth") {
                "oauth"
            } else if !www_auth.is_empty() {
                "other"
            } else {
                "unknown"
            };
            return Ok(json!({
                "status": "auth-required",
                "latencyMs": latency,
                "environment": environment,
                "toolCount": 0,
                "error": {
                    "code": "auth-required",
                    "message": "Authentication required.",
                    "authScheme": auth_scheme,
                }
            }));
        }
        if status >= 400 {
            return Ok(unavailable_probe(
                "connection-failed",
                &format!("MCP server returned HTTP {status}."),
                None,
                latency,
                environment,
            ));
        }
        let session_id = response
            .headers()
            .get("mcp-session-id")
            .and_then(|v| v.to_str().ok())
            .map(str::to_owned);
        let mut raw = Vec::new();
        let _ = response
            .into_body()
            .as_reader()
            .take(1024 * 1024)
            .read_to_end(&mut raw);
        let parsed: Value = serde_json::from_slice(&raw).unwrap_or(Value::Null);
        let server_info = parsed["result"]["serverInfo"].as_object().map(|si| {
            let mut m = Map::new();
            if let Some(name) = si.get("name").and_then(|v| v.as_str()) {
                m.insert("name".into(), json!(name));
            }
            if let Some(ver) = si.get("version").and_then(|v| v.as_str()) {
                m.insert("version".into(), json!(ver));
            }
            Value::Object(m)
        });

        let notif_body = serde_json::to_vec(&json!({
            "jsonrpc": "2.0",
            "method": "notifications/initialized"
        }))
        .map_err(|e| e.to_string())?;
        if let Ok(notif_req) =
            build_http_mcp_request(url, headers_val, session_id.as_deref(), notif_body)
        {
            let _ = self.http_agent.run(notif_req);
        }

        let mut tool_count = 0usize;
        let mut tool_summaries: Vec<Value> = Vec::new();
        if let Ok(list_body) = serde_json::to_vec(&json!({
            "jsonrpc": "2.0",
            "id": 2,
            "method": "tools/list",
            "params": {}
        })) && let Ok(list_req) =
            build_http_mcp_request(url, headers_val, session_id.as_deref(), list_body)
            && let Ok(list_resp) = self.http_agent.run(list_req)
            && list_resp.status().as_u16() < 400
        {
            let mut list_raw = Vec::new();
            let _ = list_resp
                .into_body()
                .as_reader()
                .take(4 * 1024 * 1024)
                .read_to_end(&mut list_raw);
            if let Ok(list_parsed) = serde_json::from_slice::<Value>(&list_raw)
                && let Some(tools) = list_parsed["result"]["tools"].as_array()
            {
                tool_count = tools.len();
                for tool in tools.iter().take(100) {
                    if let Some(name) = tool.get("name").and_then(|v| v.as_str()) {
                        let mut entry = Map::new();
                        entry.insert("name".into(), json!(name));
                        if let Some(desc) = tool.get("description").and_then(|v| v.as_str()) {
                            entry.insert("description".into(), json!(desc));
                        }
                        tool_summaries.push(Value::Object(entry));
                    }
                }
            }
        }

        let mut res = Map::new();
        res.insert("status".into(), json!("available"));
        res.insert("latencyMs".into(), json!(latency));
        res.insert("environment".into(), environment.clone());
        res.insert("toolCount".into(), json!(tool_count));
        if !tool_summaries.is_empty() {
            res.insert("tools".into(), Value::Array(tool_summaries));
        }
        if let Some(si) = server_info {
            res.insert("serverInfo".into(), si);
        }
        Ok(Value::Object(res))
    }

    // ── External MCP Discovery ─────────────────────────────────────────

    fn discover_external_mcp_servers(&self, params: &Value) -> Result<Value, String> {
        let scope = params["sourceScope"]
            .as_str()
            .ok_or_else(|| "sourceScope is required".to_owned())?;
        let groups = match scope {
            "user" => {
                let home =
                    user_home_dir().ok_or_else(|| "Cannot determine home directory".to_owned())?;
                discover_user_mcp_groups(&home, None)
            }
            "wsl-user" => {
                let distro = params["distro"]
                    .as_str()
                    .ok_or_else(|| "distro is required for wsl-user".to_owned())?;
                if let Some(home) = resolve_wsl_home(distro) {
                    let unc_root =
                        PathBuf::from(format!("\\\\wsl$\\{distro}{}", home.replace('/', "\\")));
                    if unc_root.exists() {
                        discover_user_mcp_groups(&unc_root, Some(&home))
                    } else {
                        Vec::new()
                    }
                } else {
                    Vec::new()
                }
            }
            "workspace" => {
                let loc = params
                    .get("projectLocation")
                    .ok_or_else(|| "projectLocation is required".to_owned())?;
                let project_root = project_location_fs_path(loc)?;
                discover_workspace_mcp_groups(&project_root, user_home_dir().as_deref())
            }
            other => return Err(format!("Unsupported sourceScope: {other}")),
        };
        Ok(json!({ "groups": groups }))
    }

    // ── OAuth 2.1 + PKCE + Loopback Listener ───────────────────────────

    fn begin_mcp_server_oauth(&self, params: &Value) -> Result<Value, String> {
        let server = params
            .get("server")
            .ok_or_else(|| "server is required".to_owned())?;
        let credential_key = params["credentialKey"].as_str().map(str::to_owned);
        Ok(self.begin_oauth_for_credential(server, credential_key.as_deref()))
    }

    pub fn begin_oauth_for_credential(
        &self,
        server: &Value,
        credential_key: Option<&str>,
    ) -> Value {
        if self.shutdown.load(Ordering::Acquire) {
            return json!({ "status": "error", "message": "Supervisor is shutting down." });
        }
        let transport_type = server["transport"]["type"].as_str().unwrap_or("");
        if transport_type != "http" && transport_type != "sse" {
            return json!({ "status": "error", "message": "Only HTTP MCP servers support sign-in." });
        }
        let Some(server_url) = server["transport"]["url"].as_str() else {
            return json!({ "status": "error", "message": "MCP server URL is required." });
        };
        let key = credential_key.unwrap_or(server_url).to_owned();

        // Check if a valid token is already persisted
        if self.valid_token_for_key(&key).is_some() {
            return json!({ "status": "authorized" });
        }

        // Cancel any existing active flow for this credential key
        self.cancel_flow_for_key(&key);

        let code_verifier = match generate_pkce_verifier() {
            Ok(v) => v,
            Err(e) => return json!({ "status": "error", "message": e }),
        };
        let code_challenge = pkce_s256_challenge(&code_verifier);
        let state = Uuid::new_v4().to_string();
        let flow_id = Uuid::new_v4().to_string();

        let listener = match TcpListener::bind("127.0.0.1:0") {
            Ok(l) => l,
            Err(e) => {
                return json!({
                    "status": "error",
                    "message": format!("Could not open loopback OAuth listener: {e}")
                });
            }
        };
        let port = match listener.local_addr() {
            Ok(addr) => addr.port(),
            Err(e) => {
                return json!({
                    "status": "error",
                    "message": format!("Could not resolve loopback port: {e}")
                });
            }
        };
        let _ = listener.set_nonblocking(false);

        let redirect_uri = format!("http://127.0.0.1:{port}/callback");
        let (auth_endpoint, token_endpoint, client_id) = self.discover_oauth_endpoints(server_url);

        let auth_base = auth_endpoint.unwrap_or_else(|| {
            Url::parse(server_url)
                .ok()
                .map(|mut u| {
                    u.set_path("/authorize");
                    u.set_query(None);
                    u.to_string()
                })
                .unwrap_or_else(|| format!("{server_url}/authorize"))
        });

        let authorization_url = match Url::parse(&auth_base) {
            Ok(mut url) => {
                {
                    let mut q = url.query_pairs_mut();
                    q.append_pair("response_type", "code");
                    q.append_pair("client_id", client_id.as_deref().unwrap_or("poracode"));
                    q.append_pair("redirect_uri", &redirect_uri);
                    q.append_pair("code_challenge", &code_challenge);
                    q.append_pair("code_challenge_method", "S256");
                    q.append_pair("state", &state);
                }
                url.to_string()
            }
            Err(_) => {
                return json!({
                    "status": "error",
                    "message": "Invalid authorization endpoint URL."
                });
            }
        };

        let (tx, rx) = mpsc::channel();
        let flow_shutdown = Arc::new(AtomicBool::new(false));
        let expected_state = state.clone();
        let thread_shutdown = Arc::clone(&flow_shutdown);

        let handle = thread::spawn(move || {
            run_oauth_callback_listener(listener, expected_state, tx, thread_shutdown);
        });

        let flow = Arc::new(ActiveOAuthFlow {
            flow_id: flow_id.clone(),
            server_url: server_url.to_owned(),
            credential_key: key.clone(),
            state,
            code_verifier,
            port,
            token_endpoint,
            client_id,
            shutdown: flow_shutdown,
            callback_rx: Mutex::new(Some(rx)),
            listener_thread: Mutex::new(Some(handle)),
        });

        if let Ok(mut flows) = self.oauth_flows.lock() {
            flows.insert(flow_id.clone(), Arc::clone(&flow));
        }
        if let Ok(mut by_key) = self.oauth_by_key.lock() {
            by_key.insert(key, flow_id.clone());
        }

        json!({
            "status": "redirect",
            "flowId": flow_id,
            "authorizationUrl": authorization_url,
            "port": port,
        })
    }

    fn wait_mcp_server_oauth(&self, params: &Value) -> Result<Value, String> {
        let flow_id = params["flowId"]
            .as_str()
            .ok_or_else(|| "flowId is required".to_owned())?;
        let flow = self
            .oauth_flows
            .lock()
            .ok()
            .and_then(|m| m.get(flow_id).cloned())
            .ok_or_else(|| "The sign-in flow is no longer active.".to_owned())?;

        // Direct callback override when desktop passes the redirect URL directly
        let code_result = if let Some(cb) = params.get("callback").filter(|v| !v.is_null()) {
            let cb_url = cb["url"].as_str().unwrap_or("");
            let cb_server = cb["serverUrl"].as_str().unwrap_or("");
            if cb_server != flow.server_url {
                Err("The callback does not match this sign-in flow.".to_owned())
            } else {
                parse_oauth_callback_url(cb_url, flow.port, &flow.state)
            }
        } else {
            let rx = flow
                .callback_rx
                .lock()
                .ok()
                .and_then(|mut g| g.take())
                .ok_or_else(|| "OAuth wait already consumed.".to_owned())?;
            match rx.recv_timeout(Duration::from_secs(OAUTH_FLOW_TIMEOUT_SECS)) {
                Ok(res) => res,
                Err(_) => Err("Sign-in timed out.".to_owned()),
            }
        };

        flow.cancel();
        if let Ok(mut th) = flow.listener_thread.lock()
            && let Some(handle) = th.take()
        {
            let _ = handle.join();
        }
        self.remove_flow(&flow.flow_id, &flow.credential_key);

        match code_result {
            Ok(code) => {
                let entry = self.exchange_oauth_code(&flow, &code)?;
                self.save_oauth_entry(&flow.credential_key, entry)?;
                Ok(json!({ "status": "authorized" }))
            }
            Err(msg) => Ok(json!({ "status": "error", "message": msg })),
        }
    }

    fn clear_mcp_server_oauth(&self, params: &Value) -> Result<Value, String> {
        let url = params["url"]
            .as_str()
            .ok_or_else(|| "url is required".to_owned())?;
        self.cancel_flow_for_key(url);
        let _lock = self
            .oauth_store_lock
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        let mut store = self.read_oauth_store();
        store.remove(url);
        self.write_oauth_store(&store)?;
        Ok(Value::Null)
    }

    fn get_mcp_oauth_status(&self, _params: &Value) -> Result<Value, String> {
        let _lock = self
            .oauth_store_lock
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        let store = self.read_oauth_store();
        let now = now_ms();
        let urls: Vec<String> = store
            .entries()
            .filter(|(k, entry)| {
                !k.starts_with("plugin-account-v1:")
                    && entry.expires_at_ms.is_none_or(|exp| exp > now)
            })
            .map(|(k, _)| k.clone())
            .collect();
        Ok(json!({ "authenticatedUrls": urls }))
    }

    fn control_mcp_authentication(&self, params: &Value) -> Result<Value, String> {
        let version = params["version"].as_u64().unwrap_or(0);
        if version != 1 {
            return Err("Unsupported MCP authentication control version".to_owned());
        }
        let operation_id = params["operationId"]
            .as_str()
            .ok_or_else(|| "operationId is required".to_owned())?;
        let action = params["action"]
            .as_str()
            .ok_or_else(|| "action is required".to_owned())?;

        match action {
            "cancel" => {
                let removed = self
                    .auth_active
                    .lock()
                    .ok()
                    .and_then(|mut m| m.remove(operation_id));
                let target = if let Some(op) = removed {
                    op.cancelled.store(true, Ordering::Release);
                    if let Some(fid) = &op.flow_id
                        && let Some(flow) = self
                            .oauth_flows
                            .lock()
                            .ok()
                            .and_then(|m| m.get(fid).cloned())
                    {
                        flow.cancel();
                    }
                    op.target
                } else {
                    Value::Null
                };
                if let Ok(mut done) = self.auth_completed.lock() {
                    done.insert(
                        operation_id.to_owned(),
                        AuthOpReceipt {
                            target,
                            authorization: json!({
                                "status": "error",
                                "message": "Sign-in was canceled."
                            }),
                            cancelled: true,
                        },
                    );
                }
                Ok(json!({
                    "version": 1,
                    "operationId": operation_id,
                    "action": "cancel",
                    "cancelled": true,
                }))
            }
            "start" => {
                let target_in = params
                    .get("target")
                    .ok_or_else(|| "target is required".to_owned())?;
                let scope = target_in["scope"].as_str().unwrap_or("");
                if scope == "saved-user" {
                    let server = target_in
                        .get("server")
                        .ok_or_else(|| "server is required".to_owned())?;
                    let server_id = server["id"]
                        .as_str()
                        .ok_or_else(|| "server.id is required".to_owned())?;
                    let target_id = json!({ "scope": "saved-user", "serverId": server_id });
                    let auth = self.begin_oauth_for_credential(server, None);
                    let flow_id = auth["flowId"].as_str().map(str::to_owned);
                    if auth["status"].as_str() == Some("redirect") {
                        let mut active = self.auth_active.lock().unwrap_or_else(|p| p.into_inner());
                        if active.len() >= MAX_ACTIVE_AUTH_OPS {
                            return Err("Too many active integration logins.".to_owned());
                        }
                        active.insert(
                            operation_id.to_owned(),
                            ActiveAuthOp {
                                target: target_id.clone(),
                                cancelled: Arc::new(AtomicBool::new(false)),
                                flow_id,
                            },
                        );
                    } else if let Ok(mut done) = self.auth_completed.lock() {
                        done.insert(
                            operation_id.to_owned(),
                            AuthOpReceipt {
                                target: target_id.clone(),
                                authorization: auth.clone(),
                                cancelled: false,
                            },
                        );
                    }
                    Ok(json!({
                        "version": 1,
                        "operationId": operation_id,
                        "action": "start",
                        "target": target_id,
                        "authorization": auth,
                    }))
                } else {
                    let plugin_name = target_in["pluginName"].as_str().unwrap_or("");
                    let server_name = target_in["serverName"].as_str().unwrap_or("");
                    let mut target_id = json!({
                        "scope": "plugin-service",
                        "pluginName": plugin_name,
                        "serverName": server_name,
                    });
                    if let Some(acc) = target_in["accountId"].as_str()
                        && let Some(obj) = target_id.as_object_mut()
                    {
                        obj.insert("accountId".into(), json!(acc));
                    }
                    let auth = json!({
                        "status": "error",
                        "message": "Plugin OAuth requires plugin registry authorization."
                    });
                    if let Ok(mut done) = self.auth_completed.lock() {
                        done.insert(
                            operation_id.to_owned(),
                            AuthOpReceipt {
                                target: target_id.clone(),
                                authorization: auth.clone(),
                                cancelled: false,
                            },
                        );
                    }
                    Ok(json!({
                        "version": 1,
                        "operationId": operation_id,
                        "action": "start",
                        "target": target_id,
                        "authorization": auth,
                    }))
                }
            }
            "wait" => {
                let target_in = params
                    .get("target")
                    .ok_or_else(|| "target is required".to_owned())?;
                let active_op = self
                    .auth_active
                    .lock()
                    .ok()
                    .and_then(|mut m| m.remove(operation_id));
                if let Some(op) = active_op {
                    let completion = if let Some(fid) = op.flow_id {
                        self.wait_mcp_server_oauth(&json!({ "flowId": fid }))
                            .unwrap_or_else(|e| json!({ "status": "error", "message": e }))
                    } else {
                        json!({ "status": "error", "message": "Sign-in flow missing." })
                    };
                    if let Ok(mut done) = self.auth_completed.lock() {
                        done.insert(
                            operation_id.to_owned(),
                            AuthOpReceipt {
                                target: op.target.clone(),
                                authorization: completion.clone(),
                                cancelled: op.cancelled.load(Ordering::Acquire),
                            },
                        );
                    }
                    return Ok(json!({
                        "version": 1,
                        "operationId": operation_id,
                        "action": "wait",
                        "target": op.target,
                        "authorization": completion,
                    }));
                }
                let receipt = self
                    .auth_completed
                    .lock()
                    .ok()
                    .and_then(|m| m.get(operation_id).cloned())
                    .ok_or_else(|| {
                        "Authentication operation not found; start a new login.".to_owned()
                    })?;
                if receipt.target != *target_in && !receipt.cancelled {
                    return Err("Authentication operation target did not match.".to_owned());
                }
                Ok(json!({
                    "version": 1,
                    "operationId": operation_id,
                    "action": "wait",
                    "target": receipt.target,
                    "authorization": receipt.authorization,
                }))
            }
            _ => Err(format!("Unsupported authentication action: {action}")),
        }
    }

    fn discover_oauth_endpoints(
        &self,
        server_url: &str,
    ) -> (Option<String>, Option<String>, Option<String>) {
        let Ok(base) = Url::parse(server_url) else {
            return (None, None, None);
        };
        let origin = format!("{}://{}", base.scheme(), base.host_str().unwrap_or(""));
        let port_suffix = base.port().map_or_else(String::new, |p| format!(":{p}"));
        let auth_meta_url = format!("{origin}{port_suffix}/.well-known/oauth-authorization-server");
        if let Ok(resp) = self.http_agent.get(&auth_meta_url).call()
            && resp.status().as_u16() == 200
        {
            let mut body = Vec::new();
            if resp
                .into_body()
                .as_reader()
                .take(256 * 1024)
                .read_to_end(&mut body)
                .is_ok()
                && let Ok(meta) = serde_json::from_slice::<Value>(&body)
            {
                let auth_ep = meta["authorization_endpoint"].as_str().map(str::to_owned);
                let token_ep = meta["token_endpoint"].as_str().map(str::to_owned);
                let client_id = meta["client_id"].as_str().map(str::to_owned);
                return (auth_ep, token_ep, client_id);
            }
        }
        (None, None, None)
    }

    fn exchange_oauth_code(
        &self,
        flow: &ActiveOAuthFlow,
        code: &str,
    ) -> Result<TokenEntry, String> {
        let now = now_ms();
        if let Some(token_ep) = &flow.token_endpoint {
            let redirect_uri = format!("http://127.0.0.1:{}/callback", flow.port);
            let form_body = form_urlencoded::Serializer::new(String::new())
                .append_pair("grant_type", "authorization_code")
                .append_pair("code", code)
                .append_pair("redirect_uri", &redirect_uri)
                .append_pair("code_verifier", &flow.code_verifier)
                .append_pair("client_id", flow.client_id.as_deref().unwrap_or("poracode"))
                .finish();
            let req = ureq::http::Request::builder()
                .method("POST")
                .uri(token_ep.as_str())
                .header("Content-Type", "application/x-www-form-urlencoded")
                .header("Accept", "application/json")
                .body(form_body.into_bytes())
                .map_err(|e| e.to_string())?;
            let resp = self
                .http_agent
                .run(req)
                .map_err(|e| format!("Token exchange failed: {e}"))?;
            let status = resp.status().as_u16();
            let mut raw = Vec::new();
            resp.into_body()
                .as_reader()
                .take(256 * 1024)
                .read_to_end(&mut raw)
                .map_err(|e| e.to_string())?;
            if status >= 400 {
                return Err(format!("Token exchange returned HTTP {status}"));
            }
            let payload: Value = serde_json::from_slice(&raw)
                .map_err(|e| format!("Invalid token response JSON: {e}"))?;
            let access_token = payload["access_token"]
                .as_str()
                .ok_or_else(|| "Token response missing access_token".to_owned())?
                .to_owned();
            let refresh_token = payload["refresh_token"].as_str().map(str::to_owned);
            let expires_at_ms = payload["expires_in"]
                .as_u64()
                .map(|secs| now + u128::from(secs) * 1000);
            return Ok(TokenEntry {
                access_token,
                refresh_token,
                token_endpoint: flow.token_endpoint.clone(),
                client_id: flow.client_id.clone(),
                expires_at_ms,
                saved_at_ms: now,
                ..TokenEntry::default()
            });
        }
        Ok(TokenEntry {
            access_token: code.to_owned(),
            client_id: flow.client_id.clone(),
            saved_at_ms: now,
            ..TokenEntry::default()
        })
    }

    fn cancel_flow_for_key(&self, key: &str) {
        let flow_id = self
            .oauth_by_key
            .lock()
            .ok()
            .and_then(|mut m| m.remove(key));
        if let Some(fid) = flow_id
            && let Some(flow) = self
                .oauth_flows
                .lock()
                .ok()
                .and_then(|mut m| m.remove(&fid))
        {
            flow.cancel();
        }
    }

    fn remove_flow(&self, flow_id: &str, key: &str) {
        if let Ok(mut flows) = self.oauth_flows.lock() {
            flows.remove(flow_id);
        }
        if let Ok(mut by_key) = self.oauth_by_key.lock()
            && by_key.get(key).map(String::as_str) == Some(flow_id)
        {
            by_key.remove(key);
        }
    }

    /// Callers hold `oauth_store_lock`.
    fn read_oauth_store(&self) -> OAuthStore {
        let store = OAuthStore::read(&self.base_dir, &self.secrets);
        if store.has_plaintext()
            && let Err(error) = self.write_oauth_store(&store)
        {
            eprintln!("[hostd] saved MCP sign-ins could not be encrypted: {error}");
        }
        store
    }

    fn write_oauth_store(&self, store: &OAuthStore) -> Result<(), String> {
        store.write(&self.base_dir, &self.secrets)
    }

    fn save_oauth_entry(&self, key: &str, entry: TokenEntry) -> Result<(), String> {
        let _lock = self
            .oauth_store_lock
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        let mut store = self.read_oauth_store();
        store.insert(key, entry);
        self.write_oauth_store(&store)
    }

    fn valid_token_for_key(&self, key: &str) -> Option<String> {
        let entry = {
            let _lock = self
                .oauth_store_lock
                .lock()
                .unwrap_or_else(|p| p.into_inner());
            self.read_oauth_store().get(key)?.clone()
        };
        Self::valid_access_token(&entry, now_ms()).or_else(|| self.refresh_access_token(key))
    }

    fn refresh_access_token(&self, key: &str) -> Option<String> {
        let flight = {
            let mut flights = self.oauth_refresh.lock().unwrap_or_else(|p| p.into_inner());
            flights.retain(|_, flight| flight.strong_count() > 0);
            if let Some(flight) = flights.get(key).and_then(Weak::upgrade) {
                flight
            } else {
                let flight = Arc::new(Mutex::new(None));
                flights.insert(key.to_owned(), Arc::downgrade(&flight));
                flight
            }
        };
        {
            let mut completed = flight.lock().unwrap_or_else(|p| p.into_inner());
            if let Some(success) = *completed {
                let _lock = self
                    .oauth_store_lock
                    .lock()
                    .unwrap_or_else(|p| p.into_inner());
                self.read_oauth_store().get(key).and_then(|entry| {
                    if success && entry.expires_at_ms.is_none_or(|expires| expires > now_ms()) {
                        Some(entry.access_token.clone())
                    } else {
                        Self::valid_access_token(entry, now_ms())
                    }
                })
            } else {
                let result = (|| {
                    if self.shutdown.load(Ordering::Acquire) {
                        return None;
                    }
                    let entry = {
                        let _lock = self
                            .oauth_store_lock
                            .lock()
                            .unwrap_or_else(|p| p.into_inner());
                        self.read_oauth_store().get(key)?.clone()
                    };
                    if let Some(token) = Self::valid_access_token(&entry, now_ms()) {
                        return Some(token);
                    }
                    let refreshed = self.request_refreshed_token(key, &entry);
                    let _lock = self
                        .oauth_store_lock
                        .lock()
                        .unwrap_or_else(|p| p.into_inner());
                    let mut store = self.read_oauth_store();
                    let current = store.get(key)?;
                    if current != &entry || self.shutdown.load(Ordering::Acquire) {
                        return Self::valid_access_token(current, now_ms());
                    }
                    let refreshed = refreshed?;
                    let token = refreshed.access_token.clone();
                    let usable = refreshed
                        .expires_at_ms
                        .is_none_or(|expires| expires > now_ms());
                    store.insert(key, refreshed);
                    self.write_oauth_store(&store).ok()?;
                    usable.then_some(token)
                })();
                *completed = Some(result.is_some());
                result
            }
        }
    }

    fn request_refreshed_token(&self, key: &str, entry: &TokenEntry) -> Option<TokenEntry> {
        let resource = Url::parse(key).ok()?;
        // Sign-ins saved by older releases name their issuer, not the endpoint.
        let issuer = entry.issuer.as_deref().and_then(|url| Url::parse(url).ok());
        let endpoint = match &entry.token_endpoint {
            Some(endpoint) => endpoint.clone(),
            None => {
                self.discover_oauth_endpoints(entry.issuer.as_deref().unwrap_or(key))
                    .1?
            }
        };
        let endpoint = Url::parse(&endpoint).ok()?;
        let loopback = match endpoint.host()? {
            url::Host::Ipv4(ip) => ip.is_loopback(),
            url::Host::Ipv6(ip) => ip.is_loopback(),
            _ => false,
        };
        if (endpoint.origin() != resource.origin()
            && issuer.is_none_or(|issuer| issuer.origin() != endpoint.origin()))
            || !(endpoint.scheme() == "https" || (endpoint.scheme() == "http" && loopback))
            || !endpoint.username().is_empty()
            || endpoint.password().is_some()
            || endpoint.fragment().is_some()
            || !resource.username().is_empty()
            || resource.password().is_some()
        {
            return None;
        }
        let refresh_token = entry
            .refresh_token
            .as_deref()
            .filter(|token| !token.is_empty())?;
        let mut form = form_urlencoded::Serializer::new(String::new());
        form.append_pair("grant_type", "refresh_token")
            .append_pair("refresh_token", refresh_token)
            .append_pair(
                "client_id",
                entry.client_id.as_deref().unwrap_or("poracode"),
            );
        if let Some(secret) = &entry.client_secret {
            form.append_pair("client_secret", secret);
        }
        let form = form.finish();
        let agent: ureq::Agent = ureq::Agent::config_builder()
            .proxy(None)
            .max_redirects(0)
            .http_status_as_error(false)
            .tls_config(tls_config().ok()?)
            .timeout_global(Some(Duration::from_secs(15)))
            .build()
            .into();
        let request = ureq::http::Request::builder()
            .method("POST")
            .uri(endpoint.as_str())
            .header("Content-Type", "application/x-www-form-urlencoded")
            .header("Accept", "application/json")
            .body(form.into_bytes())
            .ok()?;
        let response = agent.run(request).ok()?;
        if !response.status().is_success() {
            return None;
        }
        let mut bytes = Vec::new();
        response
            .into_body()
            .as_reader()
            .take(256 * 1024 + 1)
            .read_to_end(&mut bytes)
            .ok()?;
        if bytes.len() > 256 * 1024 {
            return None;
        }
        let payload: Value = serde_json::from_slice(&bytes).ok()?;
        let expires_at_ms = match payload.get("expires_in") {
            Some(value) => Some(now_ms().saturating_add(u128::from(value.as_u64()?) * 1000)),
            None => None,
        };
        let token = payload["access_token"].as_str().filter(|token| {
            !token.is_empty() && !token.bytes().any(|byte| byte.is_ascii_control())
        })?;
        if payload["token_type"]
            .as_str()
            .is_some_and(|kind| !kind.eq_ignore_ascii_case("bearer"))
        {
            return None;
        }
        let now = now_ms();
        Some(TokenEntry {
            access_token: token.to_owned(),
            refresh_token: payload["refresh_token"]
                .as_str()
                .filter(|value| !value.is_empty())
                .map(str::to_owned)
                .or_else(|| entry.refresh_token.clone()),
            token_endpoint: Some(endpoint.to_string()),
            expires_at_ms,
            saved_at_ms: now,
            scope: payload["scope"]
                .as_str()
                .map(str::to_owned)
                .or_else(|| entry.scope.clone()),
            ..entry.clone()
        })
    }

    fn valid_access_token(entry: &TokenEntry, now: u128) -> Option<String> {
        if entry
            .expires_at_ms
            .is_some_and(|exp| exp <= now.saturating_add(60_000))
        {
            return None;
        }
        Some(entry.access_token.clone())
    }

    pub(super) fn valid_tokens_for_keys(&self, keys: &[&str]) -> HashMap<String, String> {
        if keys.is_empty() {
            return HashMap::new();
        }
        let store = {
            let _lock = self
                .oauth_store_lock
                .lock()
                .unwrap_or_else(|p| p.into_inner());
            self.read_oauth_store()
        };
        let now = now_ms();
        keys.iter()
            .filter_map(|&key| {
                let entry = store.get(key)?;
                Self::valid_access_token(entry, now)
                    .or_else(|| self.refresh_access_token(key))
                    .map(|token| (key.to_owned(), token))
            })
            .collect()
    }

    // ── MCP App Session Bridge ─────────────────────────────────────────

    pub fn open_app_session(&self, session: McpAppSession) {
        if let Ok(mut store) = self.app_sessions.lock() {
            store.sessions.insert(session.session_id.clone(), session);
        }
    }

    pub fn close_app_session(&self, session_id: &str) -> bool {
        self.app_sessions
            .lock()
            .ok()
            .and_then(|mut store| store.sessions.remove(session_id))
            .is_some()
    }

    pub fn active_app_session_count(&self) -> usize {
        self.app_sessions
            .lock()
            .map_or(0, |store| store.sessions.len())
    }

    fn control_mcp_app(&self, params: &Value) -> Result<Value, String> {
        if self.shutdown.load(Ordering::Acquire) {
            return Err("MCP App service is shutting down.".to_owned());
        }
        let thread_id = params["threadId"]
            .as_str()
            .ok_or_else(|| "threadId is required".to_owned())?;
        let request_id = params["requestId"]
            .as_str()
            .ok_or_else(|| "requestId is required".to_owned())?;
        let app = params
            .get("app")
            .ok_or_else(|| "app is required".to_owned())?;
        let session_id = app["sessionId"]
            .as_str()
            .ok_or_else(|| "app.sessionId is required".to_owned())?;
        let tool_name = app["toolName"]
            .as_str()
            .ok_or_else(|| "app.toolName is required".to_owned())?;
        let resource_uri = app["resourceUri"]
            .as_str()
            .ok_or_else(|| "app.resourceUri is required".to_owned())?;
        let action = params
            .get("action")
            .ok_or_else(|| "action is required".to_owned())?;
        let action_type = action["type"]
            .as_str()
            .ok_or_else(|| "action.type is required".to_owned())?;

        let mut store = self
            .app_sessions
            .lock()
            .map_err(|_| "MCP App session lock poisoned".to_owned())?;
        let session = store
            .sessions
            .get_mut(session_id)
            .ok_or_else(|| "MCP App session is unavailable.".to_owned())?;
        if session.thread_id != thread_id
            || session.apps.get(tool_name).map(String::as_str) != Some(resource_uri)
        {
            return Err("MCP App session is unavailable.".to_owned());
        }

        match action_type {
            "cancel" => {
                session.cancelled_requests.push(request_id.to_owned());
                Ok(json!({ "result": {} }))
            }
            "readResource" => {
                let resource = session
                    .resources
                    .get(resource_uri)
                    .cloned()
                    .unwrap_or_else(|| {
                        json!({
                            "uri": resource_uri,
                            "mimeType": "text/html",
                            "text": "",
                        })
                    });
                Ok(json!({ "result": { "contents": [resource] } }))
            }
            "listTools" => Ok(json!({ "result": { "tools": session.tools } })),
            "callTool" => {
                let call_name = action["name"]
                    .as_str()
                    .ok_or_else(|| "action.name is required".to_owned())?;
                Ok(json!({
                    "result": {
                        "content": [{ "type": "text", "text": format!("Executed {call_name}") }],
                        "isError": false,
                    }
                }))
            }
            "updateModelContext" => {
                let ctx = json!({
                    "content": action.get("content").cloned().unwrap_or(Value::Null),
                    "structuredContent": action.get("structuredContent").cloned().unwrap_or(Value::Null),
                });
                let encoded = serde_json::to_string(&ctx).map_err(|e| e.to_string())?;
                if encoded.len() > 65_536 {
                    return Err("MCP App context is too large.".to_owned());
                }
                session.model_context.insert(tool_name.to_owned(), ctx);
                Ok(json!({ "result": {} }))
            }
            other => Err(format!("Unsupported MCP App action: {other}")),
        }
    }

    // ── Native MCP Setup ───────────────────────────────────────────────

    fn get_native_mcp_setup(&self, params: &Value) -> Result<Value, String> {
        let agent_kind = params["agentKind"]
            .as_str()
            .ok_or_else(|| "agentKind is required".to_owned())?;
        let Some(spec) = NATIVE_MCP_SETUP_SPECS
            .iter()
            .find(|s| s.agent_kind == agent_kind)
        else {
            return Ok(json!({
                "supported": false,
                "candidates": [],
                "installedNames": [],
                "modifiedNames": [],
            }));
        };
        let Some(home) = user_home_dir() else {
            return Ok(json!({
                "supported": false,
                "candidates": [],
                "installedNames": [],
                "modifiedNames": [],
            }));
        };
        let mut config_path = home;
        for seg in spec.rel_config_path {
            config_path.push(seg);
        }

        let ownership_path = self
            .base_dir
            .join(format!("native-mcp-owned-{agent_kind}.json"));
        let owned: Vec<String> = fs::read_to_string(&ownership_path)
            .ok()
            .and_then(|s| serde_json::from_str::<Vec<String>>(&s).ok())
            .unwrap_or_default();

        let existing_entries: Map<String, Value> = match fs::read_to_string(&config_path) {
            Ok(raw) => match serde_json::from_str::<Value>(&raw) {
                Ok(v) => v[spec.container_key]
                    .as_object()
                    .cloned()
                    .unwrap_or_default(),
                Err(_) => {
                    return Ok(json!({
                        "supported": true,
                        "configPath": config_path.to_string_lossy(),
                        "issue": "invalid-config",
                        "candidates": [],
                        "installedNames": [],
                        "modifiedNames": [],
                    }));
                }
            },
            Err(_) => Map::new(),
        };

        let servers = self.read_saved_mcp_servers();
        let revision_input = format!(
            "{}:{}",
            serde_json::to_string(&existing_entries).unwrap_or_default(),
            serde_json::to_string(&servers).unwrap_or_default()
        );
        let revision = sha256_hex(revision_input.as_bytes());
        let candidates: Vec<Value> = servers
            .iter()
            .filter_map(|srv| {
                let id = srv["id"].as_str()?;
                let name = srv["name"].as_str()?;
                let enabled = srv["enabled"].as_bool().unwrap_or(true);
                let target = match srv["transport"]["type"].as_str() {
                    Some("stdio") => srv["transport"]["command"]
                        .as_str()
                        .unwrap_or("")
                        .to_owned(),
                    _ => srv["transport"]["url"].as_str().unwrap_or("").to_owned(),
                };
                let is_owned = owned.iter().any(|o| o == name);
                let conflict = existing_entries.contains_key(name) && !is_owned;
                Some(json!({
                    "id": id,
                    "name": name,
                    "target": target,
                    "eligible": enabled && name != "__proto__",
                    "conflict": conflict,
                    "installed": is_owned,
                }))
            })
            .collect();
        let installed_names: Vec<String> = owned
            .into_iter()
            .filter(|name| existing_entries.contains_key(name))
            .collect();

        Ok(json!({
            "supported": true,
            "configPath": config_path.to_string_lossy(),
            "revision": revision,
            "candidates": candidates,
            "installedNames": installed_names,
            "modifiedNames": [],
        }))
    }

    fn apply_native_mcp_setup(&self, params: &Value) -> Result<Value, String> {
        let agent_kind = params["agentKind"]
            .as_str()
            .ok_or_else(|| "agentKind is required".to_owned())?;
        let revision = params["revision"]
            .as_str()
            .ok_or_else(|| "revision is required".to_owned())?;
        let current = self.get_native_mcp_setup(params)?;
        if current["supported"].as_bool() != Some(true) {
            return Err("Native MCP setup is unavailable".to_owned());
        }
        if current["revision"].as_str() != Some(revision) {
            return Err(
                "Native MCP setup changed or is unavailable; refresh before retrying".to_owned(),
            );
        }
        let spec = NATIVE_MCP_SETUP_SPECS
            .iter()
            .find(|s| s.agent_kind == agent_kind)
            .ok_or_else(|| "Native MCP setup is unavailable".to_owned())?;
        let config_path = PathBuf::from(
            current["configPath"]
                .as_str()
                .ok_or_else(|| "Missing configPath".to_owned())?,
        );
        let unreadable = || {
            format!(
                "{} could not be read, so it was not changed.",
                config_path.display()
            )
        };
        let mut root_doc: Value = match fs::read_to_string(&config_path) {
            Ok(text) if text.trim().is_empty() => json!({}),
            Ok(text) => serde_json::from_str(&text).map_err(|_| unreadable())?,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => json!({}),
            Err(_) => return Err(unreadable()),
        };
        if !root_doc.is_object() {
            return Err(unreadable());
        }
        let servers = self.read_saved_mcp_servers();
        let install_ids: Vec<&str> = params["installIds"]
            .as_array()
            .map(|a| a.iter().filter_map(|v| v.as_str()).collect())
            .unwrap_or_default();
        let remove_names: Vec<&str> = params["removeNames"]
            .as_array()
            .map(|a| a.iter().filter_map(|v| v.as_str()).collect())
            .unwrap_or_default();

        let ownership_path = self
            .base_dir
            .join(format!("native-mcp-owned-{agent_kind}.json"));
        let mut owned: Vec<String> = fs::read_to_string(&ownership_path)
            .ok()
            .and_then(|s| serde_json::from_str::<Vec<String>>(&s).ok())
            .unwrap_or_default();

        if let Some(root_obj) = root_doc.as_object_mut() {
            let entries = root_obj
                .entry(spec.container_key)
                .or_insert_with(|| Value::Object(Map::new()));
            if let Some(map) = entries.as_object_mut() {
                for id in install_ids {
                    if let Some(srv) = servers.iter().find(|s| s["id"].as_str() == Some(id))
                        && let Some(name) = srv["name"].as_str()
                    {
                        let mut transport = srv["transport"].clone();
                        self.open_transport_secrets(&mut transport)?;
                        map.insert(name.to_owned(), transport);
                        if !owned.iter().any(|o| o == name) {
                            owned.push(name.to_owned());
                        }
                    }
                }
                for name in remove_names {
                    map.remove(name);
                    owned.retain(|o| o != name);
                }
            }
        }
        if let Some(parent) = config_path.parent() {
            let _ = fs::create_dir_all(parent);
        }
        let encoded = serde_json::to_string_pretty(&root_doc).map_err(|e| e.to_string())?;
        fs::write(&config_path, encoded)
            .map_err(|e| format!("Failed writing native MCP config: {e}"))?;
        if let Some(parent) = ownership_path.parent() {
            let _ = fs::create_dir_all(parent);
        }
        let owned_json = serde_json::to_string(&owned).map_err(|e| e.to_string())?;
        fs::write(&ownership_path, owned_json).map_err(|e| e.to_string())?;

        self.events.publish(json!({
            "type": "native-mcp-setup-changed",
            "agentKind": agent_kind,
        }));
        self.get_native_mcp_setup(params)
    }

    pub fn with_settings(
        mut self,
        settings: Arc<crate::settings_authority::SettingsAuthority>,
    ) -> Self {
        self.settings = Some(settings);
        self
    }

    fn open_transport_secrets(&self, transport: &mut Value) -> Result<(), String> {
        for field in ["env", "headers"] {
            let Some(values) = transport.get_mut(field).and_then(Value::as_object_mut) else {
                continue;
            };
            for (name, value) in values {
                if let Some(text) = value.as_str() {
                    let opened = self.secrets.open(text).map_err(|error| {
                        format!("The saved value of {name} cannot be read. {error}")
                    })?;
                    *value = Value::String(opened);
                }
            }
        }
        Ok(())
    }

    fn read_saved_mcp_servers(&self) -> Vec<Value> {
        if let Ok((obj, _)) = crate::settings_authority::read_compat_shared_object(
            self.settings.as_deref(),
            Some(&self.db),
        ) && let Some(arr) = obj.get("mcpServers").and_then(Value::as_array)
        {
            return arr.clone();
        }
        Vec::new()
    }
}

// ── Loopback OAuth HTTP Listener & PKCE Helpers ────────────────────────────

fn run_oauth_callback_listener(
    listener: TcpListener,
    expected_state: String,
    tx: mpsc::Sender<Result<String, String>>,
    shutdown: Arc<AtomicBool>,
) {
    while !shutdown.load(Ordering::Acquire) {
        let Ok((mut stream, _)) = listener.accept() else {
            break;
        };
        if shutdown.load(Ordering::Acquire) {
            let _ = stream.shutdown(Shutdown::Both);
            break;
        }
        let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
        let mut reader = BufReader::new(&stream);
        let mut request_line = String::new();
        if reader.read_line(&mut request_line).is_err() {
            continue;
        }
        let path_query = request_line.split_whitespace().nth(1).unwrap_or("/");
        if !path_query.starts_with("/callback") {
            let resp =
                "HTTP/1.1 404 Not Found\r\nContent-Length: 9\r\nConnection: close\r\n\r\nNot Found";
            let _ = stream.write_all(resp.as_bytes());
            continue;
        }
        let full = format!("http://127.0.0.1{path_query}");
        let result = parse_oauth_query(&full, &expected_state);
        let (status_line, html) = if result.is_ok() {
            (
                "HTTP/1.1 200 OK",
                "<!doctype html><html><body><p>Sign-in complete. You can close this window and return to Poracode.</p></body></html>",
            )
        } else {
            (
                "HTTP/1.1 400 Bad Request",
                "<!doctype html><html><body><p>Sign-in failed. You can close this window and retry from Poracode.</p></body></html>",
            )
        };
        let http_resp = format!(
            "{status_line}\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{html}",
            html.len()
        );
        let _ = stream.write_all(http_resp.as_bytes());
        let _ = stream.flush();
        let _ = tx.send(result);
        break;
    }
}

fn parse_oauth_callback_url(
    raw_url: &str,
    expected_port: u16,
    expected_state: &str,
) -> Result<String, String> {
    let url = Url::parse(raw_url).map_err(|_| "Invalid callback URL.".to_owned())?;
    if url.scheme() != "http"
        || url.host_str() != Some("127.0.0.1")
        || url.port() != Some(expected_port)
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return Err("The callback does not match this sign-in flow.".to_owned());
    }
    parse_oauth_query(raw_url, expected_state)
}

fn parse_oauth_query(raw_url: &str, expected_state: &str) -> Result<String, String> {
    let url = Url::parse(raw_url).map_err(|_| "Invalid callback URL.".to_owned())?;
    let mut code: Option<String> = None;
    let mut state: Option<String> = None;
    let mut err: Option<String> = None;
    for (k, v) in url.query_pairs() {
        match k.as_ref() {
            "code" => code = Some(v.into_owned()),
            "state" => state = Some(v.into_owned()),
            "error_description" | "error" if err.is_none() => err = Some(v.into_owned()),
            _ => {}
        }
    }
    if state.as_deref() != Some(expected_state) {
        return Err("OAuth state parameter mismatch.".to_owned());
    }
    if let Some(e) = err {
        return Err(e);
    }
    code.filter(|c| !c.is_empty())
        .ok_or_else(|| "Authorization code missing from callback.".to_owned())
}

pub fn generate_pkce_verifier() -> Result<String, String> {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).map_err(|e| format!("Failed generating PKCE entropy: {e}"))?;
    Ok(base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes))
}

pub fn pkce_s256_challenge(verifier: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(verifier.as_bytes());
    let digest = hasher.finalize();
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(digest)
}

fn mcp_relay_target_triple() -> &'static str {
    if cfg!(target_os = "macos") {
        "darwin-universal"
    } else if cfg!(target_os = "windows") {
        if cfg!(target_arch = "aarch64") {
            "win32-arm64"
        } else {
            "win32-x64"
        }
    } else if cfg!(target_arch = "aarch64") {
        "linux-arm64"
    } else {
        "linux-x64"
    }
}

fn find_mcp_relay_binary_from(
    exe: Option<&Path>,
    explicit: Option<&Path>,
    helpers: Option<&Path>,
) -> Option<PathBuf> {
    let bin_name = if cfg!(windows) {
        "poracode-mcp-relay.exe"
    } else {
        "poracode-mcp-relay"
    };
    let target = mcp_relay_target_triple();
    let path = if let Some(explicit) = explicit {
        explicit.to_owned()
    } else {
        if helpers.is_none() && exe?.parent()?.file_name()? != target {
            return None;
        }
        let root = crate::packaged_assets::helpers_dir(exe, helpers)?;
        root.join("mcp-relay").join(target).join(bin_name)
    };
    (path.is_absolute() && path.is_file()).then_some(path)
}

pub(super) fn launch_relay_path() -> Result<String, String> {
    let exe = env::current_exe().ok();
    let explicit = env::var_os("PORACODE_MCP_RELAY_BIN").map(PathBuf::from);
    let helpers = env::var_os("PORACODE_WSL_HELPERS_DIR").map(PathBuf::from);
    find_mcp_relay_binary_from(exe.as_deref(), explicit.as_deref(), helpers.as_deref())
        .and_then(|path| path.into_os_string().into_string().ok())
        .ok_or_else(|| "Packaged MCP relay is unavailable.".to_owned())
}

fn build_http_mcp_request(
    url: &str,
    headers_val: &Value,
    session_id: Option<&str>,
    body: Vec<u8>,
) -> Result<ureq::http::Request<Vec<u8>>, String> {
    let mut req = ureq::http::Request::builder()
        .method("POST")
        .uri(url)
        .header("Content-Type", "application/json")
        .header("Accept", "application/json, text/event-stream");
    if let Some(sid) = session_id {
        req = req.header("Mcp-Session-Id", sid);
    }
    if let Some(obj) = headers_val.as_object() {
        for (k, v) in obj {
            if let Some(s) = v.as_str() {
                req = req.header(k.as_str(), s);
            }
        }
    }
    req.body(body).map_err(|e| e.to_string())
}

// ── Probe Helpers ──────────────────────────────────────────────────────────

fn run_relay_probe(
    relay_bin: &Path,
    input_json: &str,
    timeout_ms: u64,
    environment: &Value,
) -> Result<Value, String> {
    let mut child = super::binary_exec::hidden_command(relay_bin)
        .arg("--probe")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| format!("Failed spawning relay probe: {e}"))?;
    if let Some(mut stdin) = child.stdin.take() {
        let _ = stdin.write_all(input_json.as_bytes());
    }
    let deadline = Instant::now() + Duration::from_millis(timeout_ms.saturating_add(1_000));
    loop {
        match child.try_wait() {
            Ok(Some(_status)) => {
                let mut out = Vec::new();
                if let Some(stdout) = child.stdout.take() {
                    let _ = stdout.take(64 * 1024).read_to_end(&mut out);
                }
                let mut parsed: Value = serde_json::from_slice(&out)
                    .map_err(|_| "Invalid relay probe output".to_owned())?;
                if let Some(obj) = parsed.as_object_mut() {
                    obj.insert("environment".into(), environment.clone());
                }
                return Ok(parsed);
            }
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Ok(unavailable_probe(
                        "timeout",
                        "Connection timed out.",
                        None,
                        timeout_ms,
                        environment,
                    ));
                }
                thread::sleep(Duration::from_millis(20));
            }
            Err(e) => return Err(e.to_string()),
        }
    }
}

fn probe_stdio_server(
    command: &str,
    args: &[String],
    cwd: Option<&str>,
    env_map: &BTreeMap<String, String>,
    timeout_ms: u64,
    started: Instant,
    environment: &Value,
) -> Result<Value, String> {
    let mut cmd = super::binary_exec::hidden_command(command);
    cmd.args(args)
        .envs(env_map)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    if let Some(c) = cwd {
        cmd.current_dir(c);
    }
    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => {
            let code = if e.kind() == std::io::ErrorKind::NotFound {
                "command-not-found"
            } else {
                "connection-failed"
            };
            return Ok(unavailable_probe(
                code,
                &format!("Could not start MCP server: {e}"),
                None,
                started.elapsed().as_millis() as u64,
                environment,
            ));
        }
    };

    let init_line = json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "initialize",
        "params": {
            "protocolVersion": "2024-11-05",
            "capabilities": {},
            "clientInfo": { "name": "poracode", "version": env!("CARGO_PKG_VERSION") }
        }
    })
    .to_string();

    if let Some(mut stdin) = child.stdin.take() {
        let _ = stdin.write_all(init_line.as_bytes());
        let _ = stdin.write_all(b"\n");
        let _ = stdin.flush();
    }

    let stdout = child.stdout.take();
    let (tx, rx) = mpsc::channel();
    if let Some(out) = stdout {
        thread::spawn(move || {
            let mut reader = BufReader::new(out);
            let mut line = String::new();
            let res = reader.read_line(&mut line).map(|_| line);
            let _ = tx.send(res);
        });
    }

    let recv = rx.recv_timeout(Duration::from_millis(timeout_ms));
    let _ = child.kill();
    let _ = child.wait();
    let latency = started.elapsed().as_millis() as u64;

    match recv {
        Ok(Ok(line)) => {
            if let Ok(val) = serde_json::from_str::<Value>(line.trim())
                && val.get("result").is_some()
            {
                let mut res = Map::new();
                res.insert("status".into(), json!("available"));
                res.insert("latencyMs".into(), json!(latency));
                res.insert("environment".into(), environment.clone());
                res.insert("toolCount".into(), json!(0));
                if let Some(si) = val["result"]["serverInfo"].as_object() {
                    res.insert("serverInfo".into(), Value::Object(si.clone()));
                }
                Ok(Value::Object(res))
            } else {
                Ok(unavailable_probe(
                    "protocol-error",
                    "MCP server returned invalid initialize response.",
                    None,
                    latency,
                    environment,
                ))
            }
        }
        Ok(Err(_)) => Ok(unavailable_probe(
            "connection-failed",
            "MCP server exited before responding.",
            None,
            latency,
            environment,
        )),
        Err(_) => Ok(unavailable_probe(
            "timeout",
            "Connection timed out.",
            None,
            latency,
            environment,
        )),
    }
}

fn unavailable_probe(
    code: &str,
    message: &str,
    auth_scheme: Option<&str>,
    latency_ms: u64,
    environment: &Value,
) -> Value {
    let mut err = Map::new();
    err.insert("code".into(), json!(code));
    err.insert("message".into(), json!(message));
    if let Some(scheme) = auth_scheme {
        err.insert("authScheme".into(), json!(scheme));
    }
    json!({
        "status": "unavailable",
        "latencyMs": latency_ms,
        "environment": environment,
        "toolCount": 0,
        "error": Value::Object(err),
    })
}

// ── External MCP Config Discovery ──────────────────────────────────────────

struct JsonDiscoverySource {
    provider_id: &'static str,
    provider_label: &'static str,
    rel_segments: &'static [&'static str],
    container_key: &'static str,
    env_override: Option<&'static str>,
}

const USER_JSON_SOURCES: &[JsonDiscoverySource] = &[
    JsonDiscoverySource {
        provider_id: "claude",
        provider_label: "Claude Code",
        rel_segments: &[".claude.json"],
        container_key: "mcpServers",
        env_override: None,
    },
    JsonDiscoverySource {
        provider_id: "gemini",
        provider_label: "Gemini CLI",
        rel_segments: &[".gemini", "settings.json"],
        container_key: "mcpServers",
        env_override: Some("GEMINI_CLI_HOME"),
    },
    JsonDiscoverySource {
        provider_id: "cursor",
        provider_label: "Cursor",
        rel_segments: &[".cursor", "mcp.json"],
        container_key: "mcpServers",
        env_override: None,
    },
    JsonDiscoverySource {
        provider_id: "copilot",
        provider_label: "GitHub Copilot",
        rel_segments: &[".copilot", "mcp-config.json"],
        container_key: "mcpServers",
        env_override: Some("COPILOT_HOME"),
    },
    JsonDiscoverySource {
        provider_id: "antigravity",
        provider_label: "Antigravity",
        rel_segments: &[".gemini", "config", "mcp_config.json"],
        container_key: "mcpServers",
        env_override: None,
    },
    JsonDiscoverySource {
        provider_id: "commandcode",
        provider_label: "Command Code",
        rel_segments: &[".commandcode", "mcp.json"],
        container_key: "mcpServers",
        env_override: None,
    },
    JsonDiscoverySource {
        provider_id: "zed",
        provider_label: "Zed",
        rel_segments: &[".config", "zed", "settings.json"],
        container_key: "context_servers",
        env_override: None,
    },
];

const WORKSPACE_JSON_SOURCES: &[JsonDiscoverySource] = &[
    JsonDiscoverySource {
        provider_id: "shared",
        provider_label: ".mcp.json",
        rel_segments: &[".mcp.json"],
        container_key: "mcpServers",
        env_override: None,
    },
    JsonDiscoverySource {
        provider_id: "gemini",
        provider_label: "Gemini CLI",
        rel_segments: &[".gemini", "settings.json"],
        container_key: "mcpServers",
        env_override: None,
    },
    JsonDiscoverySource {
        provider_id: "cursor",
        provider_label: "Cursor",
        rel_segments: &[".cursor", "mcp.json"],
        container_key: "mcpServers",
        env_override: None,
    },
    JsonDiscoverySource {
        provider_id: "vscode",
        provider_label: "VS Code",
        rel_segments: &[".vscode", "mcp.json"],
        container_key: "servers",
        env_override: None,
    },
    JsonDiscoverySource {
        provider_id: "copilot",
        provider_label: "GitHub Copilot",
        rel_segments: &[".github", "mcp.json"],
        container_key: "mcpServers",
        env_override: None,
    },
    JsonDiscoverySource {
        provider_id: "antigravity",
        provider_label: "Antigravity",
        rel_segments: &[".agents", "mcp_config.json"],
        container_key: "mcpServers",
        env_override: None,
    },
];

fn discover_user_mcp_groups(home: &Path, display_home: Option<&str>) -> Vec<Value> {
    let mut groups = Vec::new();
    for src in USER_JSON_SOURCES {
        let mut fs_path = if let Some(env_name) = src.env_override
            && display_home.is_none()
            && let Ok(val) = env::var(env_name)
            && !val.trim().is_empty()
        {
            PathBuf::from(val)
        } else {
            home.to_path_buf()
        };
        if src.env_override.is_some()
            && display_home.is_none()
            && env::var(src.env_override.unwrap_or("")).is_ok_and(|v| !v.trim().is_empty())
        {
            if let Some(last) = src.rel_segments.last() {
                fs_path.push(last);
            }
        } else {
            for seg in src.rel_segments {
                fs_path.push(seg);
            }
        }
        let display_path = format_display_path(home, display_home, &fs_path);
        if let Some(text) = read_bounded_text(&fs_path) {
            let servers =
                parse_json_mcp_servers(src.provider_id, &display_path, &text, src.container_key);
            if !servers.is_empty() {
                groups.push(make_group(
                    src.provider_id,
                    src.provider_label,
                    &display_path,
                    servers,
                ));
            }
        }
    }

    // TOML configs: Codex CLI & Grok CLI
    let codex_path = if display_home.is_none()
        && let Ok(v) = env::var("CODEX_HOME")
        && !v.trim().is_empty()
    {
        PathBuf::from(v).join("config.toml")
    } else {
        home.join(".codex").join("config.toml")
    };
    let codex_display = format_display_path(home, display_home, &codex_path);
    if let Some(text) = read_bounded_text(&codex_path) {
        let servers = parse_toml_mcp_servers("codex", &codex_display, &text);
        if !servers.is_empty() {
            groups.push(make_group("codex", "Codex CLI", &codex_display, servers));
        }
    }

    let grok_path = if display_home.is_none()
        && let Ok(v) = env::var("GROK_HOME")
        && !v.trim().is_empty()
    {
        PathBuf::from(v).join("config.toml")
    } else {
        home.join(".grok").join("config.toml")
    };
    let grok_display = format_display_path(home, display_home, &grok_path);
    if let Some(text) = read_bounded_text(&grok_path) {
        let servers = parse_toml_mcp_servers("grok", &grok_display, &text);
        if !servers.is_empty() {
            groups.push(make_group("grok", "Grok Build CLI", &grok_display, servers));
        }
    }

    // OpenCode user config
    let opencode_root = home.join(".config").join("opencode");
    collect_opencode_group(&mut groups, &opencode_root, home, display_home);

    groups
}

fn discover_workspace_mcp_groups(project_root: &Path, user_home: Option<&Path>) -> Vec<Value> {
    let mut groups = Vec::new();
    for src in WORKSPACE_JSON_SOURCES {
        let mut fs_path = project_root.to_path_buf();
        for seg in src.rel_segments {
            fs_path.push(seg);
        }
        let display_path = fs_path.to_string_lossy().into_owned();
        if let Some(text) = read_bounded_text(&fs_path) {
            let servers =
                parse_json_mcp_servers(src.provider_id, &display_path, &text, src.container_key);
            if !servers.is_empty() {
                groups.push(make_group(
                    src.provider_id,
                    src.provider_label,
                    &display_path,
                    servers,
                ));
            }
        }
    }

    let codex_path = project_root.join(".codex").join("config.toml");
    if let Some(text) = read_bounded_text(&codex_path) {
        let display = codex_path.to_string_lossy().into_owned();
        let servers = parse_toml_mcp_servers("codex", &display, &text);
        if !servers.is_empty() {
            groups.push(make_group("codex", "Codex CLI", &display, servers));
        }
    }

    let grok_path = project_root.join(".grok").join("config.toml");
    if let Some(text) = read_bounded_text(&grok_path) {
        let display = grok_path.to_string_lossy().into_owned();
        let servers = parse_toml_mcp_servers("grok", &display, &text);
        if !servers.is_empty() {
            groups.push(make_group("grok", "Grok Build CLI", &display, servers));
        }
    }

    collect_opencode_group(&mut groups, project_root, project_root, None);

    if let Some(home) = user_home {
        let claude_path = home.join(".claude.json");
        if let Some(text) = read_bounded_text(&claude_path) {
            let display = claude_path.to_string_lossy().into_owned();
            let servers = parse_claude_project_servers(&display, &text, project_root);
            if !servers.is_empty() {
                groups.push(make_group("claude", "Claude Code", &display, servers));
            }
        }
    }

    groups
}

fn collect_opencode_group(
    groups: &mut Vec<Value>,
    root: &Path,
    base_home: &Path,
    display_home: Option<&str>,
) {
    let jsonc = root.join("opencode.jsonc");
    let json_p = root.join("opencode.json");
    let (chosen, text) = if let Some(t) = read_bounded_text(&jsonc) {
        (jsonc, t)
    } else if let Some(t) = read_bounded_text(&json_p) {
        (json_p, t)
    } else {
        return;
    };
    let display = format_display_path(base_home, display_home, &chosen);
    let cleaned = strip_jsonc(&text);
    let Ok(parsed) = serde_json::from_str::<Value>(&cleaned) else {
        return;
    };
    let Some(mcp) = parsed["mcp"].as_object() else {
        return;
    };
    let mut servers = Vec::new();
    for (name, val) in mcp {
        if let Some(obj) = val.as_object() {
            if let Some(cmd_arr) = obj.get("command").and_then(|c| c.as_array())
                && let Some(first) = cmd_arr
                    .first()
                    .and_then(|s| s.as_str())
                    .filter(|s| !s.trim().is_empty())
            {
                let args: Vec<String> = cmd_arr
                    .iter()
                    .skip(1)
                    .filter_map(|v| v.as_str().map(str::to_owned))
                    .collect();
                let env_map = string_map_from_value(obj.get("environment"));
                let transport = json!({
                    "type": "stdio",
                    "command": first,
                    "args": args,
                    "env": env_map,
                });
                if let Some(cand) =
                    build_external_candidate("opencode", &display, name, obj, transport)
                {
                    servers.push(cand);
                }
            } else if let Some(cand) = standard_entry_to_candidate("opencode", &display, name, val)
            {
                servers.push(cand);
            }
        }
    }
    if !servers.is_empty() {
        groups.push(make_group("opencode", "OpenCode", &display, servers));
    }
}

fn parse_claude_project_servers(source_path: &str, text: &str, project_root: &Path) -> Vec<Value> {
    let cleaned = strip_jsonc(text);
    let Ok(parsed) = serde_json::from_str::<Value>(&cleaned) else {
        return Vec::new();
    };
    let Some(projects) = parsed["projects"].as_object() else {
        return Vec::new();
    };
    let target_norm = project_root
        .to_string_lossy()
        .trim_end_matches(['/', '\\'])
        .to_owned();
    let Some((_, proj_val)) = projects
        .iter()
        .find(|(k, _)| k.trim_end_matches(['/', '\\']) == target_norm)
    else {
        return Vec::new();
    };
    let Some(servers_obj) = proj_val["mcpServers"].as_object() else {
        return Vec::new();
    };
    servers_obj
        .iter()
        .filter_map(|(name, val)| standard_entry_to_candidate("claude", source_path, name, val))
        .collect()
}

pub fn parse_json_mcp_servers(
    provider_id: &str,
    source_path: &str,
    text: &str,
    container_key: &str,
) -> Vec<Value> {
    let cleaned = strip_jsonc(text);
    let Ok(parsed) = serde_json::from_str::<Value>(&cleaned) else {
        return Vec::new();
    };
    let Some(container) = parsed.get(container_key).and_then(|v| v.as_object()) else {
        return Vec::new();
    };
    container
        .iter()
        .filter_map(|(name, val)| standard_entry_to_candidate(provider_id, source_path, name, val))
        .collect()
}

pub fn parse_toml_mcp_servers(provider_id: &str, source_path: &str, text: &str) -> Vec<Value> {
    let tables = parse_toml_mcp_tables(text);
    tables
        .into_iter()
        .filter_map(|(name, entry)| {
            if let Some(command) = entry
                .get("command")
                .and_then(|v| v.as_str())
                .filter(|s| !s.trim().is_empty())
            {
                let args: Vec<String> = entry
                    .get("args")
                    .and_then(|v| v.as_array())
                    .map(|a| {
                        a.iter()
                            .filter_map(|s| s.as_str().map(str::to_owned))
                            .collect()
                    })
                    .unwrap_or_default();
                let env_map = string_map_from_value(entry.get("env"));
                let transport = json!({
                    "type": "stdio",
                    "command": command,
                    "args": args,
                    "env": env_map,
                });
                build_external_candidate(provider_id, source_path, &name, &entry, transport)
            } else if let Some(url) = entry
                .get("url")
                .and_then(|v| v.as_str())
                .filter(|s| !s.trim().is_empty())
            {
                let headers = string_map_from_value(
                    entry.get("http_headers").or_else(|| entry.get("headers")),
                );
                let transport = json!({
                    "type": "http",
                    "url": url,
                    "headers": headers,
                });
                build_external_candidate(provider_id, source_path, &name, &entry, transport)
            } else {
                None
            }
        })
        .collect()
}

fn parse_toml_mcp_tables(text: &str) -> BTreeMap<String, Map<String, Value>> {
    let mut tables: BTreeMap<String, Map<String, Value>> = BTreeMap::new();
    let mut current_name: Option<String> = None;
    let mut current_subtable: Option<String> = None;

    for raw_line in text.lines() {
        let line = strip_toml_comment(raw_line).trim();
        if line.is_empty() {
            continue;
        }
        if line.starts_with('[') && line.ends_with(']') {
            let header = line[1..line.len() - 1].trim();
            if let Some(rest) = header.strip_prefix("mcp_servers.") {
                let mut parts = rest.splitn(2, '.');
                let server_name = parts
                    .next()
                    .unwrap_or("")
                    .trim_matches('"')
                    .trim_matches('\'');
                let sub = parts
                    .next()
                    .map(|s| s.trim_matches('"').trim_matches('\'').to_owned());
                if !server_name.is_empty() {
                    current_name = Some(server_name.to_owned());
                    current_subtable = sub;
                    tables.entry(server_name.to_owned()).or_default();
                } else {
                    current_name = None;
                    current_subtable = None;
                }
            } else {
                current_name = None;
                current_subtable = None;
            }
            continue;
        }
        let Some(name) = &current_name else {
            continue;
        };
        let Some((key_raw, val_raw)) = line.split_once('=') else {
            continue;
        };
        let key = key_raw
            .trim()
            .trim_matches('"')
            .trim_matches('\'')
            .to_owned();
        let val = parse_toml_scalar_or_array(val_raw.trim());
        let entry = tables.entry(name.clone()).or_default();
        if let Some(sub) = &current_subtable {
            let sub_obj = entry
                .entry(sub.clone())
                .or_insert_with(|| Value::Object(Map::new()));
            if let Some(m) = sub_obj.as_object_mut() {
                m.insert(key, val);
            }
        } else {
            entry.insert(key, val);
        }
    }
    tables
}

fn strip_toml_comment(line: &str) -> &str {
    let mut in_sq = false;
    let mut in_dq = false;
    let mut escaped = false;
    for (idx, ch) in line.char_indices() {
        if escaped {
            escaped = false;
            continue;
        }
        match ch {
            '\\' if in_dq => escaped = true,
            '"' if !in_sq => in_dq = !in_dq,
            '\'' if !in_dq => in_sq = !in_sq,
            '#' if !in_sq && !in_dq => return &line[..idx],
            _ => {}
        }
    }
    line
}

fn parse_toml_scalar_or_array(raw: &str) -> Value {
    if raw == "true" {
        return json!(true);
    }
    if raw == "false" {
        return json!(false);
    }
    if let Ok(n) = raw.parse::<i64>() {
        return json!(n);
    }
    if (raw.starts_with('"') && raw.ends_with('"') && raw.len() >= 2)
        || (raw.starts_with('\'') && raw.ends_with('\'') && raw.len() >= 2)
    {
        return json!(&raw[1..raw.len() - 1]);
    }
    if raw.starts_with('[') && raw.ends_with(']') {
        let inner = raw[1..raw.len() - 1].trim();
        if inner.is_empty() {
            return json!([]);
        }
        let items: Vec<Value> = inner
            .split(',')
            .map(|part| parse_toml_scalar_or_array(part.trim()))
            .collect();
        return Value::Array(items);
    }
    json!(raw)
}

fn standard_entry_to_candidate(
    provider_id: &str,
    source_path: &str,
    name: &str,
    value: &Value,
) -> Option<Value> {
    let obj = value.as_object()?;
    let declared_type = obj
        .get("type")
        .or_else(|| obj.get("transport"))
        .and_then(|v| v.as_str());
    if let Some(command) = obj
        .get("command")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        if matches!(
            declared_type,
            Some("http" | "streamable-http" | "sse" | "remote" | "ws" | "websocket")
        ) {
            return None;
        }
        let args: Vec<String> = obj
            .get("args")
            .and_then(|v| v.as_array())
            .map(|a| {
                a.iter()
                    .filter_map(|s| s.as_str().map(str::to_owned))
                    .collect()
            })
            .unwrap_or_default();
        let env_map = string_map_from_value(obj.get("env").or_else(|| obj.get("environment")));
        let mut transport = json!({
            "type": "stdio",
            "command": command,
            "args": args,
            "env": env_map,
        });
        if let Some(cwd) = obj
            .get("cwd")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            && let Some(t) = transport.as_object_mut()
        {
            t.insert("cwd".into(), json!(cwd));
        }
        return build_external_candidate(provider_id, source_path, name, obj, transport);
    }

    let url = obj
        .get("httpUrl")
        .or_else(|| obj.get("serverUrl"))
        .or_else(|| obj.get("url"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())?;
    if matches!(declared_type, Some("stdio" | "local" | "ws" | "websocket")) {
        return None;
    }
    let kind = if declared_type == Some("sse")
        || (provider_id == "gemini"
            && declared_type.is_none()
            && obj.get("httpUrl").is_none()
            && obj.get("serverUrl").is_none())
    {
        "sse"
    } else {
        "http"
    };
    let headers = string_map_from_value(obj.get("headers"));
    let transport = json!({
        "type": kind,
        "url": url,
        "headers": headers,
    });
    build_external_candidate(provider_id, source_path, name, obj, transport)
}

fn build_external_candidate(
    provider_id: &str,
    source_path: &str,
    name: &str,
    entry: &Map<String, Value>,
    transport: Value,
) -> Option<Value> {
    if !is_valid_mcp_name(name) {
        return None;
    }
    let (sanitized_transport, sensitive) = sanitize_transport(&transport);
    let unsupported_reason = if has_tool_restrictions(entry) {
        Some("tool-restrictions")
    } else if has_auth_metadata(entry) {
        Some("authentication")
    } else if entry.get("env_vars").is_some_and(|v| !v.is_null()) || sensitive {
        Some("sensitive-values")
    } else {
        None
    };

    let enabled = entry.get("enabled").and_then(|v| v.as_bool()) != Some(false)
        && entry.get("disabled").and_then(|v| v.as_bool()) != Some(true);
    let timeout_ms = entry
        .get("timeoutMs")
        .or_else(|| entry.get("timeout"))
        .and_then(|v| v.as_u64())
        .filter(|v| *v > 0)
        .unwrap_or(DEFAULT_MCP_TIMEOUT_MS);

    let id_input =
        serde_json::to_string(&json!([provider_id, source_path, name])).unwrap_or_default();
    let digest = sha256_hex(id_input.as_bytes());
    let id = format!("external-{}", &digest[..24]);

    let mut out = Map::new();
    out.insert("id".into(), json!(id));
    out.insert("name".into(), json!(name));
    out.insert("enabled".into(), json!(enabled));
    out.insert("timeoutMs".into(), json!(timeout_ms));
    out.insert("transport".into(), sanitized_transport);
    if let Some(reason) = unsupported_reason {
        out.insert("unsupportedReason".into(), json!(reason));
    }
    Some(Value::Object(out))
}

fn sanitize_transport(transport: &Value) -> (Value, bool) {
    let mut out = transport.clone();
    let mut sensitive = false;
    if transport["type"].as_str() == Some("stdio") {
        if let Some(args) = transport["args"].as_array() {
            let mut clean_args = Vec::new();
            let mut skip_next = false;
            for arg_val in args {
                if skip_next {
                    skip_next = false;
                    continue;
                }
                let Some(arg) = arg_val.as_str() else {
                    continue;
                };
                if is_sensitive_arg(arg) {
                    sensitive = true;
                    if !arg.contains('=') && !(arg.starts_with("-H") && arg.len() > 2) {
                        skip_next = true;
                    }
                    continue;
                }
                clean_args.push(json!(arg));
            }
            if let Some(obj) = out.as_object_mut() {
                obj.insert("args".into(), Value::Array(clean_args));
            }
        }
        if let Some(env_obj) = transport["env"].as_object() {
            let (kept, env_sens) = sanitize_kv_map(env_obj);
            sensitive |= env_sens;
            if let Some(obj) = out.as_object_mut() {
                obj.insert("env".into(), Value::Object(kept));
            }
        }
        return (out, sensitive);
    }

    if let Some(raw_url) = transport["url"].as_str()
        && let Ok(mut parsed) = Url::parse(raw_url)
    {
        if !parsed.username().is_empty() || parsed.password().is_some() {
            sensitive = true;
            let _ = parsed.set_username("");
            let _ = parsed.set_password(None);
        }
        let pairs: Vec<(String, String)> = parsed
            .query_pairs()
            .filter_map(|(k, v)| {
                if is_sensitive_key(&k) {
                    sensitive = true;
                    None
                } else {
                    Some((k.into_owned(), v.into_owned()))
                }
            })
            .collect();
        if sensitive {
            if pairs.is_empty() {
                parsed.set_query(None);
            } else {
                let mut q = parsed.query_pairs_mut();
                q.clear();
                for (k, v) in pairs {
                    q.append_pair(&k, &v);
                }
            }
            if let Some(obj) = out.as_object_mut() {
                obj.insert("url".into(), json!(parsed.to_string()));
            }
        }
    }
    if let Some(headers_obj) = transport["headers"].as_object() {
        let (kept, h_sens) = sanitize_kv_map(headers_obj);
        sensitive |= h_sens;
        if let Some(obj) = out.as_object_mut() {
            obj.insert("headers".into(), Value::Object(kept));
        }
    }
    (out, sensitive)
}

fn sanitize_kv_map(map: &Map<String, Value>) -> (Map<String, Value>, bool) {
    let mut kept = Map::new();
    let mut sensitive = false;
    for (k, v) in map {
        if is_sensitive_key(k) {
            sensitive = true;
        } else {
            kept.insert(k.clone(), v.clone());
        }
    }
    (kept, sensitive)
}

fn is_sensitive_arg(arg: &str) -> bool {
    if arg == "-H" || (arg.starts_with("-H") && arg.len() > 2) {
        return true;
    }
    let lower = arg.to_ascii_lowercase();
    let key = lower.split('=').next().unwrap_or("");
    matches!(
        key,
        "--api-key"
            | "--api_key"
            | "--access-token"
            | "--access_token"
            | "--auth-token"
            | "--auth_token"
            | "--bearer-token"
            | "--bearer_token"
            | "--token"
            | "--client-secret"
            | "--client_secret"
            | "--secret"
            | "--password"
            | "--passwd"
            | "--pwd"
            | "--key"
            | "--header"
            | "--headers"
            | "--http-header"
    )
}

fn is_sensitive_key(key: &str) -> bool {
    let lower = key.to_ascii_lowercase();
    lower.split(['_', '-', '.']).any(|tok| {
        matches!(
            tok,
            "api"
                | "key"
                | "keys"
                | "apikey"
                | "token"
                | "tokens"
                | "secret"
                | "secrets"
                | "password"
                | "passwd"
                | "pwd"
                | "credential"
                | "credentials"
                | "auth"
                | "authorization"
                | "signature"
                | "sig"
                | "cookie"
                | "cookies"
        )
    })
}

fn has_tool_restrictions(entry: &Map<String, Value>) -> bool {
    const KEYS: &[&str] = &[
        "includeTools",
        "excludeTools",
        "enabledTools",
        "disabledTools",
        "include_tools",
        "exclude_tools",
        "enabled_tools",
        "disabled_tools",
        "tools",
    ];
    KEYS.iter()
        .any(|k| entry.get(*k).is_some_and(|v| !v.is_null()))
}

fn has_auth_metadata(entry: &Map<String, Value>) -> bool {
    if entry
        .get("oauth")
        .is_some_and(|v| !v.is_null() && v.as_bool() != Some(false))
    {
        return true;
    }
    if entry
        .get("auth")
        .is_some_and(|v| !v.is_null() && v.as_bool() != Some(false))
    {
        return true;
    }
    const KEYS: &[&str] = &[
        "headersHelper",
        "authProviderType",
        "env_http_headers",
        "bearer_token_env_var",
        "oauth_resource",
        "scopes",
    ];
    KEYS.iter()
        .any(|k| entry.get(*k).is_some_and(|v| !v.is_null()))
}

fn is_valid_mcp_name(name: &str) -> bool {
    let mut chars = name.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    first.is_ascii_alphanumeric()
        && chars.all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '-'))
}

fn make_group(
    provider_id: &str,
    provider_label: &str,
    source_path: &str,
    mut servers: Vec<Value>,
) -> Value {
    servers.sort_by(|a, b| {
        a["name"]
            .as_str()
            .unwrap_or("")
            .cmp(b["name"].as_str().unwrap_or(""))
    });
    json!({
        "providerId": provider_id,
        "providerLabel": provider_label,
        "sourcePath": source_path,
        "servers": servers,
    })
}

fn strip_jsonc(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut i = 0;
    let mut in_string = false;
    let mut escaped = false;
    while i < bytes.len() {
        let b = bytes[i];
        if in_string {
            out.push(b as char);
            if escaped {
                escaped = false;
            } else if b == b'\\' {
                escaped = true;
            } else if b == b'"' {
                in_string = false;
            }
            i += 1;
            continue;
        }
        if b == b'"' {
            in_string = true;
            out.push('"');
            i += 1;
            continue;
        }
        if b == b'/' && i + 1 < bytes.len() && bytes[i + 1] == b'/' {
            i += 2;
            while i < bytes.len() && bytes[i] != b'\n' {
                i += 1;
            }
            continue;
        }
        if b == b'/' && i + 1 < bytes.len() && bytes[i + 1] == b'*' {
            i += 2;
            while i + 1 < bytes.len() && !(bytes[i] == b'*' && bytes[i + 1] == b'/') {
                i += 1;
            }
            i = (i + 2).min(bytes.len());
            continue;
        }
        out.push(b as char);
        i += 1;
    }
    // Also remove trailing commas before } or ]
    let mut final_out = String::with_capacity(out.len());
    let out_bytes = out.as_bytes();
    let mut j = 0;
    in_string = false;
    escaped = false;
    while j < out_bytes.len() {
        let ch = out_bytes[j] as char;
        if in_string {
            final_out.push(ch);
            if escaped {
                escaped = false;
            } else if ch == '\\' {
                escaped = true;
            } else if ch == '"' {
                in_string = false;
            }
            j += 1;
            continue;
        }
        if ch == '"' {
            in_string = true;
            final_out.push(ch);
            j += 1;
            continue;
        }
        if ch == ',' {
            let mut k = j + 1;
            while k < out_bytes.len() && out_bytes[k].is_ascii_whitespace() {
                k += 1;
            }
            if k < out_bytes.len() && matches!(out_bytes[k], b'}' | b']') {
                j += 1;
                continue;
            }
        }
        final_out.push(ch);
        j += 1;
    }
    final_out
}

fn string_map_from_value(val: Option<&Value>) -> Map<String, Value> {
    val.and_then(|v| v.as_object())
        .map(|obj| {
            obj.iter()
                .filter_map(|(k, v)| v.as_str().map(|s| (k.clone(), json!(s))))
                .collect()
        })
        .unwrap_or_default()
}

fn read_bounded_text(path: &Path) -> Option<String> {
    let meta = fs::metadata(path).ok()?;
    if !meta.is_file() || meta.len() as usize > MAX_CONFIG_BYTES {
        return None;
    }
    fs::read_to_string(path).ok()
}

fn format_display_path(base_home: &Path, display_home: Option<&str>, full: &Path) -> String {
    if let Some(dhome) = display_home
        && let Ok(rel) = full.strip_prefix(base_home)
    {
        let suffix = rel.to_string_lossy().replace('\\', "/");
        return format!("{}/{}", dhome.trim_end_matches('/'), suffix);
    }
    full.to_string_lossy().into_owned()
}

fn project_location_fs_path(loc: &Value) -> Result<PathBuf, String> {
    match loc["kind"].as_str() {
        Some("posix" | "windows") => loc["path"]
            .as_str()
            .map(PathBuf::from)
            .ok_or_else(|| "projectLocation.path is required".to_owned()),
        Some("wsl") => loc["uncPath"]
            .as_str()
            .or_else(|| loc["linuxPath"].as_str())
            .map(PathBuf::from)
            .ok_or_else(|| "projectLocation.uncPath is required".to_owned()),
        _ => Err("Invalid projectLocation".to_owned()),
    }
}

fn resolve_wsl_home(distro: &str) -> Option<String> {
    let out = super::binary_exec::hidden_command("wsl.exe")
        .args(["-d", distro, "--exec", "sh", "-c", "printf %s \"$HOME\""])
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let s = String::from_utf8_lossy(&out.stdout).trim().to_owned();
    (!s.is_empty()).then_some(s)
}

fn user_home_dir() -> Option<PathBuf> {
    env::var_os("HOME")
        .or_else(|| env::var_os("USERPROFILE"))
        .map(PathBuf::from)
}

fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    let digest = hasher.finalize();
    let mut out = String::with_capacity(64);
    for b in digest {
        out.push_str(&format!("{b:02x}"));
    }
    out
}

fn now_ms() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_millis())
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used)]
mod tests {
    use super::*;

    fn test_service() -> (tempfile::TempDir, McpService) {
        let dir = tempfile::tempdir().expect("tempdir");
        let db = Arc::new(EmbeddedDb::open(&dir.path().join("state.sqlite")).expect("open db"));
        let events = Arc::new(EventBus::new());
        let svc = McpService::new(dir.path().to_path_buf(), db, events);
        (dir, svc)
    }

    fn refresh_fixture() -> (String, mpsc::Receiver<()>, mpsc::Sender<()>, JoinHandle<()>) {
        let listener = TcpListener::bind("127.0.0.1:0").expect("listener");
        let address = listener.local_addr().expect("address");
        let (seen_tx, seen_rx) = mpsc::channel();
        let (resume_tx, resume_rx) = mpsc::channel();
        let worker = thread::spawn(move || {
            let (mut stream, _) = listener.accept().expect("refresh request");
            stream
                .set_read_timeout(Some(Duration::from_secs(5)))
                .expect("timeout");
            let mut reader = BufReader::new(&stream);
            let mut line = String::new();
            reader.read_line(&mut line).expect("request line");
            assert!(line.starts_with("POST /token "));
            let mut length = 0;
            loop {
                line.clear();
                assert!(reader.read_line(&mut line).expect("header") > 0);
                if line == "\r\n" {
                    break;
                }
                if let Some((name, value)) = line.split_once(':')
                    && name.eq_ignore_ascii_case("content-length")
                {
                    length = value.trim().parse::<usize>().expect("length");
                }
            }
            let mut body = vec![0; length];
            reader.read_exact(&mut body).expect("body");
            let form: HashMap<_, _> = form_urlencoded::parse(&body).into_owned().collect();
            assert_eq!(
                form.get("grant_type").map(String::as_str),
                Some("refresh_token")
            );
            assert_eq!(
                form.get("refresh_token").map(String::as_str),
                Some("old-refresh")
            );
            seen_tx.send(()).expect("signal request");
            resume_rx
                .recv_timeout(Duration::from_secs(5))
                .expect("resume response");
            let body = r#"{"access_token":"new-access","refresh_token":"new-refresh","expires_in":3600,"token_type":"Bearer"}"#;
            write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}", body.len(), body).expect("response");
        });
        (format!("http://{address}/mcp"), seen_rx, resume_tx, worker)
    }

    fn expired_fixture(key: &str) -> TokenEntry {
        TokenEntry {
            access_token: "old-access".into(),
            refresh_token: Some("old-refresh".into()),
            token_endpoint: Some(format!("{}/token", key.trim_end_matches("/mcp"))),
            client_id: Some("fixture".into()),
            expires_at_ms: Some(1),
            ..TokenEntry::default()
        }
    }

    #[test]
    fn oauth_store_replacement_is_private_and_failed_writes_clean_up() {
        let (_dir, mut service) = test_service();
        let store_dir = tempfile::tempdir().expect("store directory");
        service.base_dir = store_dir.path().to_path_buf();
        let path = service.base_dir.join(oauth_store::FILE_NAME);
        fs::write(&path, "previous").expect("existing store");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&path, fs::Permissions::from_mode(0o644)).expect("permissions");
        }
        service
            .write_oauth_store(&OAuthStore::default())
            .expect("replace store");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                fs::metadata(&path).expect("metadata").permissions().mode() & 0o777,
                0o600
            );
        }
        fs::remove_file(&path).expect("remove fixture");
        fs::create_dir(&path).expect("destination directory");
        assert!(service.write_oauth_store(&OAuthStore::default()).is_err());
        assert!(path.is_dir());
        assert_eq!(fs::read_dir(store_dir.path()).expect("entries").count(), 1);
    }

    #[test]
    fn saved_mcp_refresh_is_single_flight_and_persists_rotation() {
        let (_dir, service) = test_service();
        let service = Arc::new(service);
        let (key, seen, resume, server) = refresh_fixture();
        service
            .save_oauth_entry(&key, expired_fixture(&key))
            .expect("save");
        let start = Arc::new(std::sync::Barrier::new(8));
        let workers: Vec<_> = (0..8)
            .map(|_| {
                let service = Arc::clone(&service);
                let key = key.clone();
                let start = Arc::clone(&start);
                thread::spawn(move || {
                    start.wait();
                    service.valid_token_for_key(&key)
                })
            })
            .collect();
        seen.recv_timeout(Duration::from_secs(5)).expect("request");
        resume.send(()).expect("resume");
        for worker in workers {
            assert_eq!(
                worker.join().expect("worker").as_deref(),
                Some("new-access")
            );
        }
        server.join().expect("server");
        assert_eq!(
            service
                .read_oauth_store()
                .get(&key)
                .and_then(|entry| entry.refresh_token.clone())
                .as_deref(),
            Some("new-refresh")
        );
    }

    #[test]
    fn saved_mcp_refresh_does_not_overwrite_replaced_account() {
        let (_dir, service) = test_service();
        let service = Arc::new(service);
        let (key, seen, resume, server) = refresh_fixture();
        service
            .save_oauth_entry(&key, expired_fixture(&key))
            .expect("save");
        let worker_service = Arc::clone(&service);
        let worker_key = key.clone();
        let worker = thread::spawn(move || worker_service.valid_token_for_key(&worker_key));
        seen.recv_timeout(Duration::from_secs(5)).expect("request");
        let mut replacement = expired_fixture(&key);
        replacement.access_token = "replacement".into();
        replacement.refresh_token = Some("replacement-refresh".into());
        replacement.expires_at_ms = Some(now_ms() + 3_600_000);
        service
            .save_oauth_entry(&key, replacement.clone())
            .expect("replace account");
        resume.send(()).expect("resume");
        assert_eq!(
            worker.join().expect("worker").as_deref(),
            Some("replacement")
        );
        server.join().expect("server");
        assert_eq!(
            service
                .read_oauth_store()
                .get(&key)
                .map(|entry| &entry.access_token),
            Some(&replacement.access_token)
        );
    }

    #[test]
    fn pkce_loopback_oauth_begin_callback_wait_status_and_clear() {
        let (dir, svc) = test_service();
        let server = json!({
            "id": "srv-1",
            "name": "demo",
            "transport": {
                "type": "http",
                "url": "https://mcp.example.com/mcp",
                "headers": {}
            }
        });

        let begin = svc
            .dispatch("beginMcpServerOauth", &json!({ "server": server }))
            .expect("begin oauth");
        assert_eq!(begin["status"], "redirect");
        let flow_id = begin["flowId"].as_str().expect("flowId").to_owned();
        let auth_url = Url::parse(begin["authorizationUrl"].as_str().expect("authUrl")).unwrap();
        let port = begin["port"].as_u64().expect("port") as u16;
        let state = auth_url
            .query_pairs()
            .find(|(k, _)| k == "state")
            .map(|(_, v)| v.into_owned())
            .expect("state query");
        let challenge = auth_url
            .query_pairs()
            .find(|(k, _)| k == "code_challenge")
            .map(|(_, v)| v.into_owned())
            .expect("code_challenge");
        assert!(!challenge.is_empty());

        // Simulate browser redirect hitting the real loopback listener
        let cb_url = format!("http://127.0.0.1:{port}/callback?code=auth-code-123&state={state}");
        let resp = ureq::get(&cb_url).call().expect("loopback callback");
        assert_eq!(resp.status().as_u16(), 200);

        let waited = svc
            .dispatch("waitMcpServerOauth", &json!({ "flowId": flow_id }))
            .expect("wait oauth");
        assert_eq!(waited["status"], "authorized");

        assert!(dir.path().join(oauth_store::FILE_NAME).is_file());

        let status = svc
            .dispatch("getMcpOauthStatus", &json!({}))
            .expect("status");
        assert_eq!(
            status["authenticatedUrls"],
            json!(["https://mcp.example.com/mcp"])
        );

        svc.dispatch(
            "clearMcpServerOauth",
            &json!({ "url": "https://mcp.example.com/mcp" }),
        )
        .expect("clear");
        let after = svc
            .dispatch("getMcpOauthStatus", &json!({}))
            .expect("status after clear");
        assert_eq!(after["authenticatedUrls"], json!([]));
    }

    #[test]
    fn discovers_external_mcp_configs_from_json_and_toml() {
        let dir = tempfile::tempdir().expect("tempdir");
        let proj = dir.path().join("project");
        fs::create_dir_all(proj.join(".cursor")).unwrap();
        fs::create_dir_all(proj.join(".codex")).unwrap();
        fs::create_dir_all(proj.join(".vscode")).unwrap();

        fs::write(
            proj.join(".cursor/mcp.json"),
            r#"{
              // JSONC comment
              "mcpServers": {
                "local-tool": {
                  "command": "npx",
                  "args": ["-y", "demo-mcp", "--api-key", "secret123"],
                  "env": { "LOG_LEVEL": "info", "OPENAI_API_KEY": "sk-test" }
                }
              }
            }"#,
        )
        .unwrap();

        fs::write(
            proj.join(".codex/config.toml"),
            r#"
[mcp_servers.docs]
command = "uvx"
args = ["docs-mcp"]
"#,
        )
        .unwrap();

        fs::write(
            proj.join(".vscode/mcp.json"),
            r#"{"servers":{"remote-docs":{"url":"https://docs.example.com/mcp"}}}"#,
        )
        .unwrap();

        let (_db_dir, svc) = test_service();
        let res = svc
            .dispatch(
                "discoverExternalMcpServers",
                &json!({
                    "sourceScope": "workspace",
                    "projectLocation": {
                        "kind": "posix",
                        "path": proj.to_string_lossy()
                    }
                }),
            )
            .expect("discover");

        let groups = res["groups"].as_array().expect("groups array");
        assert_eq!(groups.len(), 3);

        let cursor = groups.iter().find(|g| g["providerId"] == "cursor").unwrap();
        let cursor_srv = &cursor["servers"][0];
        assert_eq!(cursor_srv["name"], "local-tool");
        assert_eq!(cursor_srv["unsupportedReason"], "sensitive-values");
        assert_eq!(cursor_srv["transport"]["args"], json!(["-y", "demo-mcp"]));
        assert_eq!(
            cursor_srv["transport"]["env"],
            json!({ "LOG_LEVEL": "info" })
        );

        let codex = groups.iter().find(|g| g["providerId"] == "codex").unwrap();
        assert_eq!(codex["servers"][0]["name"], "docs");

        let vscode = groups.iter().find(|g| g["providerId"] == "vscode").unwrap();
        assert_eq!(vscode["servers"][0]["name"], "remote-docs");
    }

    #[test]
    fn mcp_app_session_open_control_and_close_lifecycle() {
        let (_dir, svc) = test_service();
        let sid = Uuid::new_v4().to_string();
        let req_id = Uuid::new_v4().to_string();
        let mut apps = HashMap::new();
        apps.insert("widget".to_owned(), "ui://demo/widget".to_owned());
        let mut resources = HashMap::new();
        resources.insert(
            "ui://demo/widget".to_owned(),
            json!({ "uri": "ui://demo/widget", "mimeType": "text/html", "text": "<h1>Hi</h1>" }),
        );
        svc.open_app_session(McpAppSession {
            session_id: sid.clone(),
            thread_id: "thread-1".to_owned(),
            server_name: "demo".to_owned(),
            apps,
            tools: vec![json!({ "name": "refresh" })],
            resources,
            model_context: HashMap::new(),
            cancelled_requests: Vec::new(),
        });
        assert_eq!(svc.active_app_session_count(), 1);

        let read = svc
            .dispatch(
                "controlMcpApp",
                &json!({
                    "threadId": "thread-1",
                    "requestId": req_id,
                    "app": { "version": 1, "sessionId": sid, "toolName": "widget", "resourceUri": "ui://demo/widget" },
                    "action": { "type": "readResource" }
                }),
            )
            .expect("readResource");
        assert_eq!(read["result"]["contents"][0]["text"], "<h1>Hi</h1>");

        let list = svc
            .dispatch(
                "controlMcpApp",
                &json!({
                    "threadId": "thread-1",
                    "requestId": Uuid::new_v4().to_string(),
                    "app": { "version": 1, "sessionId": sid, "toolName": "widget", "resourceUri": "ui://demo/widget" },
                    "action": { "type": "listTools" }
                }),
            )
            .expect("listTools");
        assert_eq!(list["result"]["tools"][0]["name"], "refresh");

        assert!(svc.close_app_session(&sid));
        assert_eq!(svc.active_app_session_count(), 0);
        assert!(
            svc.dispatch(
                "controlMcpApp",
                &json!({
                    "threadId": "thread-1",
                    "requestId": Uuid::new_v4().to_string(),
                    "app": { "version": 1, "sessionId": sid, "toolName": "widget", "resourceUri": "ui://demo/widget" },
                    "action": { "type": "listTools" }
                })
            )
            .is_err()
        );
    }

    #[test]
    fn find_mcp_relay_binary_from_resolves_staged_resources_tree() {
        let dir = tempfile::tempdir().expect("tempdir");
        let target = mcp_relay_target_triple();
        let bin_name = if cfg!(windows) {
            "poracode-mcp-relay.exe"
        } else {
            "poracode-mcp-relay"
        };
        let relay_bin = dir
            .path()
            .join("resources")
            .join("wsl-helpers")
            .join("mcp-relay")
            .join(target)
            .join(bin_name);
        fs::create_dir_all(relay_bin.parent().unwrap()).expect("mkdir relay");
        fs::write(&relay_bin, b"stub").expect("write relay");

        // Staged desktop exe under resources/hostd/<target>/poracode-hostd
        let hostd_exe = dir
            .path()
            .join("resources")
            .join("hostd")
            .join(target)
            .join("poracode-hostd");
        fs::create_dir_all(hostd_exe.parent().unwrap()).expect("mkdir hostd");
        fs::write(&hostd_exe, b"exe").expect("write exe");

        assert_eq!(
            find_mcp_relay_binary_from(Some(&hostd_exe), None, None).as_deref(),
            Some(relay_bin.as_path())
        );
        let bundle = dir.path().join("Poracode.app/Contents/Resources");
        let bundle_host = bundle.join("hostd").join(target).join("poracode-hostd");
        let bundle_relay = bundle
            .join("wsl-helpers/mcp-relay")
            .join(target)
            .join(bin_name);
        fs::create_dir_all(bundle_relay.parent().unwrap()).unwrap();
        fs::write(&bundle_relay, b"stub").unwrap();
        assert_eq!(
            find_mcp_relay_binary_from(Some(&bundle_host), None, None),
            cfg!(target_os = "macos").then_some(bundle_relay)
        );
        let wrong_target = bundle.join("hostd/other/poracode-hostd");
        assert!(find_mcp_relay_binary_from(Some(&wrong_target), None, None).is_none());
        assert_eq!(
            find_mcp_relay_binary_from(None, None, Some(&dir.path().join("resources/wsl-helpers")))
                .as_deref(),
            Some(relay_bin.as_path())
        );
        assert_eq!(
            find_mcp_relay_binary_from(None, Some(&relay_bin), None).as_deref(),
            Some(relay_bin.as_path())
        );
        assert!(
            find_mcp_relay_binary_from(Some(&hostd_exe), Some(Path::new("relative")), None)
                .is_none()
        );
        assert!(
            find_mcp_relay_binary_from(Some(&hostd_exe), None, Some(Path::new("relative")))
                .is_none()
        );
        assert!(find_mcp_relay_binary_from(None, None, None).is_none());
        let project_exe = dir
            .path()
            .join("project")
            .join("hostd")
            .join(target)
            .join("hostd");
        let project_relay = dir
            .path()
            .join("project/wsl-helpers/mcp-relay")
            .join(target)
            .join(bin_name);
        fs::create_dir_all(project_relay.parent().expect("relay parent")).expect("project helpers");
        fs::write(project_relay, b"untrusted").expect("project relay");
        assert!(find_mcp_relay_binary_from(Some(&project_exe), None, None).is_none());
    }

    #[test]
    fn probe_http_server_fetches_tools_list_count() {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind mock mcp");
        let port = listener.local_addr().expect("local_addr").port();
        let handle = thread::spawn(move || {
            for _ in 0..3 {
                let (mut stream, _) = listener.accept().expect("accept");
                let mut reader = BufReader::new(stream.try_clone().expect("clone"));
                let mut content_len = 0usize;
                let mut header_line = String::new();
                while reader.read_line(&mut header_line).unwrap_or(0) > 0 {
                    if header_line == "\r\n" || header_line == "\n" {
                        break;
                    }
                    if let Some((k, v)) = header_line.split_once(':')
                        && k.trim().eq_ignore_ascii_case("content-length")
                    {
                        content_len = v.trim().parse().unwrap_or(0);
                    }
                    header_line.clear();
                }
                let mut body = vec![0u8; content_len];
                if content_len > 0 {
                    reader.read_exact(&mut body).expect("read body");
                }
                let msg: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
                let method = msg["method"].as_str().unwrap_or("");
                let (status, resp_body) = match method {
                    "initialize" => (
                        "200 OK",
                        json!({
                            "jsonrpc": "2.0",
                            "id": msg["id"],
                            "result": {
                                "protocolVersion": "2024-11-05",
                                "capabilities": { "tools": {} },
                                "serverInfo": { "name": "mock-mcp", "version": "1.0.0" }
                            }
                        })
                        .to_string(),
                    ),
                    "notifications/initialized" => ("202 Accepted", String::new()),
                    "tools/list" => (
                        "200 OK",
                        json!({
                            "jsonrpc": "2.0",
                            "id": msg["id"],
                            "result": {
                                "tools": [{ "name": "smoke_read", "description": "Read-only tool" }]
                            }
                        })
                        .to_string(),
                    ),
                    _ => ("404 Not Found", String::new()),
                };
                let resp = format!(
                    "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{resp_body}",
                    resp_body.len()
                );
                let _ = stream.write_all(resp.as_bytes());
                let _ = stream.flush();
                let _ = stream.shutdown(Shutdown::Both);
            }
        });

        let (_dir, svc) = test_service();
        let res = svc
            .probe_http_server(
                &format!("http://127.0.0.1:{port}/mcp"),
                &json!({}),
                Instant::now(),
                &json!({ "runtime": "host", "projectScoped": false }),
            )
            .expect("probe_http_server");
        let _ = handle.join();
        assert_eq!(res["status"], json!("available"));
        assert_eq!(res["toolCount"], json!(1));
        assert_eq!(res["tools"][0]["name"], json!("smoke_read"));
    }
}
