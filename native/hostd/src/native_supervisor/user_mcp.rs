use std::collections::{BTreeMap, HashMap, HashSet};

use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use poracode_supervisor::RuntimeLane;
use poracode_supervisor::acp_client::McpServer;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use url::Url;

use crate::db::EmbeddedDb;

#[derive(Clone)]
pub struct UserMcpServer {
    pub id: String,
    pub name: String,
    pub timeout_ms: u64,
    pub disabled_tools: Vec<String>,
    pub approval_mode: Option<McpApprovalMode>,
    pub transport: UserMcpTransport,
}

#[derive(Clone, Copy, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum McpApprovalMode {
    Approve,
}

impl UserMcpServer {
    /// A built-in server in the shape of a saved one.
    pub(super) fn from_builtin(server: &McpServer) -> Self {
        let (name, transport) = match server {
            McpServer::Stdio {
                name,
                command,
                args,
                env,
            } => (
                name,
                UserMcpTransport::Stdio {
                    command: command.clone(),
                    args: args.clone(),
                    env: env
                        .iter()
                        .map(|entry| (entry.name.clone(), entry.value.clone()))
                        .collect(),
                    cwd: None,
                },
            ),
            McpServer::Http { name, url, headers } | McpServer::Sse { name, url, headers } => {
                let url = url.clone();
                let headers = headers
                    .iter()
                    .map(|entry| (entry.name.clone(), entry.value.clone()))
                    .collect();
                let transport = if matches!(server, McpServer::Http { .. }) {
                    UserMcpTransport::Http { url, headers }
                } else {
                    UserMcpTransport::Sse { url, headers }
                };
                (name, transport)
            }
        };
        Self {
            id: name.clone(),
            name: name.clone(),
            timeout_ms: super::providers::builtin_mcp_timeout_ms(name),
            disabled_tools: Vec::new(),
            approval_mode: None,
            transport,
        }
    }

    pub(super) fn settings_name(&self) -> String {
        let normalized = self.name.replace('.', "_");
        let normalized = normalized.trim_matches('_');
        if normalized == self.name {
            return self.name.clone();
        }
        let hash = crate::auth::sha256_hex(&json!([self.name, self.id]).to_string());
        format!("{normalized}_{}", &hash[..8])
    }
}

#[derive(Clone, Serialize)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum UserMcpTransport {
    Stdio {
        command: String,
        args: Vec<String>,
        env: BTreeMap<String, String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        cwd: Option<String>,
    },
    Http {
        url: String,
        headers: BTreeMap<String, String>,
    },
    Sse {
        url: String,
        headers: BTreeMap<String, String>,
    },
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SavedServer {
    id: String,
    name: String,
    #[serde(default = "default_timeout")]
    timeout_ms: u64,
    #[serde(default)]
    disabled_tools: Vec<String>,
    approval_mode: Option<McpApprovalMode>,
    transport: SavedTransport,
}

fn default_timeout() -> u64 {
    30_000
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "lowercase")]
enum SavedTransport {
    Stdio {
        command: String,
        #[serde(default)]
        args: Vec<String>,
        #[serde(default)]
        env: BTreeMap<String, String>,
        cwd: Option<String>,
    },
    Http {
        url: String,
        #[serde(default)]
        headers: BTreeMap<String, String>,
    },
    Sse {
        url: String,
        #[serde(default)]
        headers: BTreeMap<String, String>,
    },
}

fn valid_name(name: &str) -> bool {
    let mut bytes = name.bytes();
    bytes.next().is_some_and(|b| b.is_ascii_alphanumeric())
        && bytes.all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'-'))
        && ![
            "browser",
            "crossagents",
            "chrome",
            "computer_use",
            "poracode",
        ]
        .iter()
        .any(|reserved| name.eq_ignore_ascii_case(reserved))
}

pub(crate) fn valid_url(value: &str) -> bool {
    Url::parse(value).is_ok_and(|url| {
        matches!(url.scheme(), "http" | "https")
            && url.host_str().is_some()
            && url.username().is_empty()
            && url.password().is_none()
            && url.fragment().is_none()
    })
}

pub(crate) fn valid_headers(headers: &BTreeMap<String, String>) -> bool {
    let mut names = HashSet::new();
    headers.iter().all(|(name, value)| {
        !name.is_empty()
            && names.insert(name.to_ascii_lowercase())
            && name
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"!#$%&'*+-.^_`|~".contains(&b))
            && !value.bytes().any(|b| b == 0 || b == b'\r' || b == b'\n')
    })
}

fn project_servers(
    global: &[Value],
    project: &[Value],
    overrides: &Value,
) -> Result<Vec<UserMcpServer>, String> {
    if !overrides.is_null()
        && !overrides.as_object().is_some_and(|entries| {
            entries
                .iter()
                .all(|(id, enabled)| !id.is_empty() && enabled.is_boolean())
        })
    {
        return Err("Invalid MCP server overrides.".to_owned());
    }
    let mut merged: Vec<&Value> = Vec::new();
    let mut indices: HashMap<String, usize> = HashMap::new();
    for server in global.iter().chain(project) {
        let Some(name) = server.get("name").and_then(Value::as_str) else {
            continue;
        };
        let key = name.to_ascii_lowercase();
        if let Some(&index) = indices.get(&key) {
            merged[index] = server;
        } else {
            indices.insert(key, merged.len());
            merged.push(server);
        }
    }
    let mut resolved = Vec::new();
    for server in merged {
        let Some(name) = server.get("name").and_then(Value::as_str) else {
            continue;
        };
        if !valid_name(name) {
            continue;
        }
        if server
            .get("enabled")
            .is_some_and(|value| !value.is_boolean())
        {
            return Err("Invalid saved MCP server configuration.".to_owned());
        }
        let id = server.get("id").and_then(Value::as_str).unwrap_or("");
        let enabled = overrides
            .get(id)
            .and_then(Value::as_bool)
            .or_else(|| server.get("enabled").and_then(Value::as_bool))
            .unwrap_or(true);
        if !enabled {
            continue;
        }
        let saved: SavedServer = serde_json::from_value(server.clone())
            .map_err(|_| "Invalid saved MCP server configuration.".to_owned())?;
        if saved.id.is_empty()
            || saved.id.contains('\0')
            || saved.timeout_ms == 0
            || saved.disabled_tools.iter().any(String::is_empty)
        {
            return Err("Invalid saved MCP server configuration.".to_owned());
        }
        let transport = match saved.transport {
            SavedTransport::Stdio {
                command,
                args,
                env,
                cwd,
            } => {
                if command.is_empty()
                    || command.contains('\0')
                    || args.iter().any(|arg| arg.contains('\0'))
                    || env.iter().any(|(key, value)| {
                        key.is_empty() || key.contains(['=', '\0']) || value.contains('\0')
                    })
                    || cwd
                        .as_ref()
                        .is_some_and(|path| path.is_empty() || path.contains('\0'))
                {
                    return Err("Invalid saved MCP server configuration.".to_owned());
                }
                UserMcpTransport::Stdio {
                    command,
                    args,
                    env,
                    cwd,
                }
            }
            SavedTransport::Http { url, headers } => {
                if !valid_url(&url) || !valid_headers(&headers) {
                    return Err("Invalid saved MCP server configuration.".to_owned());
                }
                UserMcpTransport::Http { url, headers }
            }
            SavedTransport::Sse { url, headers } => {
                if !valid_url(&url) || !valid_headers(&headers) {
                    return Err("Invalid saved MCP server configuration.".to_owned());
                }
                UserMcpTransport::Sse { url, headers }
            }
        };
        resolved.push(UserMcpServer {
            id: saved.id,
            name: saved.name,
            timeout_ms: saved.timeout_ms,
            disabled_tools: saved.disabled_tools,
            approval_mode: saved.approval_mode,
            transport,
        });
    }
    Ok(resolved)
}

/// One enabled saved server, or nothing when it is disabled or invalid.
pub(super) fn parse_saved(saved: &Value) -> Option<UserMcpServer> {
    project_servers(std::slice::from_ref(saved), &[], &Value::Null)
        .ok()?
        .pop()
}

pub(super) fn wrap_relay(server: &mut UserMcpServer, relay_path: &str) {
    let stdio = server.disabled_tools.is_empty()
        && matches!(server.transport, UserMcpTransport::Stdio { .. });
    wrap(server, relay_path, stdio);
}

/// The relay's full proxy even for stdio, which also keeps the host's
/// environment from the server.
pub(super) fn wrap_filter(server: &mut UserMcpServer, relay_path: &str) {
    wrap(server, relay_path, false);
}

fn wrap(server: &mut UserMcpServer, relay_path: &str, stdio: bool) {
    let config = json!({
        "version": if stdio { 1 } else { 3 },
        "server": {"name":server.name,"timeoutMs":server.timeout_ms,"transport":server.transport},
        "disabledTools":server.disabled_tools,
    });
    let key = if stdio {
        "PORACODE_MCP_STDIO_CONFIG"
    } else {
        "PORACODE_MCP_FILTER_CONFIG_V3"
    };
    server.transport = UserMcpTransport::Stdio {
        command: relay_path.to_owned(),
        args: Vec::new(),
        env: BTreeMap::from([(key.to_owned(), URL_SAFE_NO_PAD.encode(config.to_string()))]),
        cwd: None,
    };
    server.disabled_tools.clear();
}

/// Gives a Streamable HTTP server to an agent as a stdio server: the relay
/// passes every message through and applies the disabled tools. Other
/// transports are left as they are.
pub(super) fn wrap_http_relay(server: &mut UserMcpServer, relay_path: &str) {
    let UserMcpTransport::Http { url, headers } = &server.transport else {
        return;
    };
    let config = json!({
        "version": 1,
        "url": url,
        "headers": headers,
        "timeoutMs": server.timeout_ms,
        "disabledTools": server.disabled_tools,
    });
    server.transport = UserMcpTransport::Stdio {
        command: relay_path.to_owned(),
        args: Vec::new(),
        env: BTreeMap::from([(
            "PORACODE_MCP_HTTP_RELAY_CONFIG".to_owned(),
            URL_SAFE_NO_PAD.encode(config.to_string()),
        )]),
        cwd: None,
    };
    server.disabled_tools.clear();
}

/// Puts the server behind the relay that trims tool schemas, for an agent whose
/// model rejects deeper ones or patterns it cannot compile.
pub(super) fn wrap_schema_limits(server: &mut UserMcpServer, relay_path: &str, max_depth: usize) {
    let filtering = !server.disabled_tools.is_empty();
    let mut config = json!({
        "version": 3,
        "maxSchemaDepth": max_depth,
        "omitInvalidSchemaPatterns": true,
        "server": {"name":server.name,"timeoutMs":server.timeout_ms,"transport":server.transport},
        "disabledTools": server.disabled_tools,
    });
    let mut env = BTreeMap::new();
    if !filtering {
        config["schemaOnly"] = json!(true);
        // The schema-only relay hands its own environment on to a stdio server.
        if let UserMcpTransport::Stdio {
            env: server_env, ..
        } = &server.transport
        {
            env.clone_from(server_env);
        }
    }
    env.insert(
        "PORACODE_MCP_FILTER_CONFIG_V3".to_owned(),
        URL_SAFE_NO_PAD.encode(config.to_string()),
    );
    server.transport = UserMcpTransport::Stdio {
        command: relay_path.to_owned(),
        args: Vec::new(),
        env,
        cwd: None,
    };
    server.disabled_tools.clear();
}

pub(super) fn prepare_relays(
    servers: &mut [UserMcpServer],
    lane: RuntimeLane,
) -> Result<(), String> {
    if matches!(lane, RuntimeLane::PiJsonl | RuntimeLane::OpenCodeHttpSse) {
        return Ok(());
    }
    let mut relay = None;
    for server in servers {
        let cwd_wrapper = lane != RuntimeLane::CodexJsonRpc
            && matches!(
                server.transport,
                UserMcpTransport::Stdio { cwd: Some(_), .. }
            );
        let sse_wrapper = matches!(lane, RuntimeLane::CodexJsonRpc | RuntimeLane::MuseMsp)
            && matches!(server.transport, UserMcpTransport::Sse { .. });
        if cwd_wrapper || sse_wrapper || !server.disabled_tools.is_empty() {
            if relay.is_none() {
                relay = Some(super::mcp::launch_relay_path()?);
            }
            if let Some(path) = &relay {
                wrap_relay(server, path);
            }
        }
    }
    Ok(())
}

pub(crate) fn resolve(
    db: &EmbeddedDb,
    settings: &Value,
    thread_id: &str,
    overrides: &Value,
) -> Result<(Vec<UserMcpServer>, Value), String> {
    let thread = db
        .execute_op("read_thread", &json!({"id": thread_id}))
        .map_err(|_| "Failed to read MCP project scope.".to_owned())?;
    if thread.is_null() {
        return Ok((Vec::new(), Value::Null));
    }
    let project_id = thread
        .get("projectId")
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty())
        .ok_or_else(|| "Missing MCP project scope.".to_owned())?;
    let project = db
        .execute_op("read_project", &json!({"id": project_id}))
        .map_err(|_| "Failed to read MCP project scope.".to_owned())?;
    if project.is_null() {
        return Err("Missing MCP project scope.".to_owned());
    }
    let global = settings
        .get("mcpServers")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or_default();
    let local = project
        .get("mcpServers")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or_default();
    Ok((project_servers(global, local, overrides)?, project))
}

/// Open sealed environment values and headers. A server whose secret cannot be
/// opened is left out, so it never receives the stored ciphertext, and its name
/// is returned.
pub(super) fn open_secrets(
    secrets: &crate::secret_keyring::SecretKeyring,
    servers: &mut Vec<UserMcpServer>,
) -> Vec<String> {
    let mut locked = Vec::new();
    servers.retain_mut(|server| {
        let values = match &mut server.transport {
            UserMcpTransport::Stdio { env, .. } => env,
            UserMcpTransport::Http { headers, .. } | UserMcpTransport::Sse { headers, .. } => {
                headers
            }
        };
        match secrets.open_all(values) {
            Ok(()) => true,
            Err(error) => {
                eprintln!(
                    "[hostd] MCP server {} was not started: {error}",
                    server.name
                );
                locked.push(server.name.clone());
                false
            }
        }
    });
    locked
}

pub(super) fn apply_cached_tokens(service: &super::mcp::McpService, servers: &mut [UserMcpServer]) {
    let keys: Vec<&str> = servers
        .iter()
        .filter_map(|server| match &server.transport {
            UserMcpTransport::Http { url, headers } | UserMcpTransport::Sse { url, headers }
                if !headers
                    .keys()
                    .any(|key| key.eq_ignore_ascii_case("authorization")) =>
            {
                Some(url.as_str())
            }
            _ => None,
        })
        .collect();
    let tokens = service.valid_tokens_for_keys(&keys);
    for server in servers {
        let (url, headers) = match &mut server.transport {
            UserMcpTransport::Http { url, headers } | UserMcpTransport::Sse { url, headers } => {
                (url, headers)
            }
            UserMcpTransport::Stdio { .. } => continue,
        };
        if !headers
            .keys()
            .any(|key| key.eq_ignore_ascii_case("authorization"))
            && let Some(token) = tokens.get(url)
            && !token.is_empty()
            && !token.bytes().any(|byte| byte.is_ascii_control())
        {
            headers.insert("Authorization".to_owned(), format!("Bearer {token}"));
        }
    }
}

#[cfg(test)]
#[allow(clippy::expect_used)]
mod tests {
    use super::*;

    fn server(id: &str, name: &str, enabled: bool) -> Value {
        json!({
            "id": id, "name": name, "enabled": enabled,
            "transport": { "type": "stdio", "command": "tool", "args": ["--stdio"] }
        })
    }

    #[test]
    fn relay_preserves_policy_and_working_directory_inside_the_envelope() {
        let mut item = server("id", "tools", true);
        item["transport"]["cwd"] = json!("/private/work");
        item["transport"]["env"] = json!({"API_KEY":"fixture-secret"});
        for restricted in [false, true] {
            item["disabledTools"] = if restricted {
                json!(["delete"])
            } else {
                json!([])
            };
            let mut servers =
                project_servers(&[item.clone()], &[], &json!({})).expect("saved server");
            wrap_relay(&mut servers[0], "/trusted/relay");
            assert!(servers[0].disabled_tools.is_empty());
            let UserMcpTransport::Stdio {
                command,
                args,
                env,
                cwd,
            } = &servers[0].transport
            else {
                unreachable!()
            };
            assert_eq!(command, "/trusted/relay");
            assert!(args.is_empty() && cwd.is_none());
            let key = if restricted {
                "PORACODE_MCP_FILTER_CONFIG_V3"
            } else {
                "PORACODE_MCP_STDIO_CONFIG"
            };
            let decoded = URL_SAFE_NO_PAD.decode(&env[key]).expect("base64");
            let config: Value = serde_json::from_slice(&decoded).expect("envelope");
            assert_eq!(config["version"], if restricted { 3 } else { 1 });
            assert_eq!(config["disabledTools"], item["disabledTools"]);
            assert_eq!(config["server"]["transport"], item["transport"]);
        }
    }

    #[test]
    fn project_entries_mask_global_before_overrides_and_filtering() {
        let global = [
            server("global", "Docs", true),
            server("other", "Other", true),
        ];
        let project = [
            server("project", "docs", false),
            server("reserved", "computer_use", true),
        ];
        let resolved =
            project_servers(&global, &project, &json!({})).expect("resolve project servers");
        assert_eq!(resolved.len(), 1);
        assert_eq!(resolved[0].id, "other");
        let resolved = project_servers(
            &global,
            &project,
            &json!({ "project": true, "other": false }),
        )
        .expect("resolve server overrides");
        assert_eq!(resolved.len(), 1);
        assert_eq!(resolved[0].id, "project");
    }

    #[test]
    fn rejects_invalid_active_transports_without_exposing_values() {
        for transport in [
            json!({ "type": "http", "url": "https://user:secret@example.test/mcp" }),
            json!({ "type": "sse", "url": "https://example.test/mcp", "headers": { "X-Key": "bad\r\nvalue" } }),
            json!({ "type": "http", "url": "https://example.test/mcp", "headers": { "Authorization": "one", "authorization": "two" } }),
            json!({ "type": "stdio", "command": "bad\0command" }),
        ] {
            let mut item = server("id", "docs", true);
            item["transport"] = transport;
            let error = project_servers(&[item], &[], &json!({}))
                .err()
                .expect("reject invalid transport");
            assert_eq!(error, "Invalid saved MCP server configuration.");
        }
    }

    #[test]
    fn preserves_explicit_transport_settings_and_tool_policy() {
        let item = json!({
            "id": "id", "name": "docs", "enabled": true, "timeoutMs": 1200,
            "disabledTools": ["write"],
            "transport": { "type": "http", "url": "https://example.test/mcp", "headers": { "Authorization": "Bearer example" } }
        });
        let resolved =
            project_servers(&[item], &[], &json!({})).expect("resolve explicit transport");
        assert_eq!(resolved[0].timeout_ms, 1200);
        assert_eq!(resolved[0].disabled_tools, ["write"]);
        assert!(
            matches!(&resolved[0].transport, UserMcpTransport::Http { headers, .. } if headers.get("Authorization").is_some())
        );
    }

    #[test]
    fn approval_requires_explicit_saved_mode() {
        let mut item = server("id", "docs", true);
        let resolved = project_servers(&[item.clone()], &[], &json!({"id": true}))
            .expect("resolve default policy");
        assert!(resolved[0].approval_mode.is_none());
        item["approvalMode"] = json!("approve");
        let resolved = project_servers(&[item.clone()], &[], &json!({"id": true}))
            .expect("resolve explicit approval");
        assert!(resolved[0].approval_mode == Some(McpApprovalMode::Approve));
        assert!(
            project_servers(
                &[item.clone()],
                &[],
                &json!({"id": {"approvalMode": "approve"}})
            )
            .is_err()
        );
        for invalid in [json!(true), json!("always"), json!({"approve": true})] {
            item["approvalMode"] = invalid;
            assert!(project_servers(&[item.clone()], &[], &json!({})).is_err());
        }
    }

    #[test]
    fn resolves_only_the_persisted_threads_project_with_admitted_settings() {
        let dir = tempfile::tempdir().expect("temporary directory");
        let db = EmbeddedDb::open(&dir.path().join("host.db")).expect("open database");
        let events = crate::events::EventBus::new();
        for (project, server_id) in [("one", "one-server"), ("two", "two-server")] {
            db.upsert_project(
                &json!({
                    "id": project, "name": project,
                    "location": { "kind": "posix", "path": "/tmp" },
                    "mcpServers": [server(server_id, server_id, true)],
                    "createdAt": "2026-01-01T00:00:00.000Z"
                }),
                0,
                &events,
            )
            .expect("save project");
        }
        db.upsert_thread(
            &json!({ "id": "thread", "projectId": "one", "title": "Thread", "agentKind": "codex" }),
            0,
            &events,
        )
        .expect("save thread");
        let settings = json!({ "mcpServers": [server("global", "global", true)] });
        let (resolved, _) =
            resolve(&db, &settings, "thread", &json!({})).expect("resolve thread scope");
        assert_eq!(
            resolved
                .iter()
                .map(|server| server.id.as_str())
                .collect::<Vec<_>>(),
            ["global", "one-server"]
        );
        assert!(
            resolve(&db, &settings, "missing", &json!({}))
                .expect("resolve missing thread")
                .0
                .is_empty()
        );
    }

    #[test]
    fn cached_authorization_never_overrides_explicit_headers() {
        use std::{fs, sync::Arc};

        let dir = tempfile::tempdir().expect("temporary directory");
        let db = Arc::new(EmbeddedDb::open(&dir.path().join("host.db")).expect("open database"));
        let events = Arc::new(crate::events::EventBus::new());
        let service = super::super::mcp::McpService::new(dir.path().to_path_buf(), db, events);
        fs::write(
            dir.path().join("mcp-oauth.json"),
            r#"{"version":1,"servers":{"https://example.test/mcp":{"accessToken":"cached","tokenEndpoint":"https://example.test/token","savedAtMs":1},"https://example.test/expired":{"accessToken":"expired","tokenEndpoint":"https://example.test/token","savedAtMs":1,"expiresAtMs":1}}}"#,
        )
        .expect("write synthetic OAuth store");
        let servers = [
            json!({ "id": "a", "name": "a", "transport": { "type": "http", "url": "https://example.test/mcp" } }),
            json!({ "id": "b", "name": "b", "transport": { "type": "sse", "url": "https://example.test/mcp", "headers": { "authorization": "explicit" } } }),
            json!({ "id": "c", "name": "c", "transport": { "type": "http", "url": "https://example.test/expired" } }),
        ];
        let mut resolved = project_servers(&servers, &[], &json!({})).expect("resolve servers");
        apply_cached_tokens(&service, &mut resolved);
        assert!(
            matches!(&resolved[0].transport, UserMcpTransport::Http { headers, .. } if headers.get("Authorization").is_some_and(|value| value == "Bearer cached"))
        );
        assert!(
            matches!(&resolved[1].transport, UserMcpTransport::Sse { headers, .. } if headers.len() == 1 && headers.get("authorization").is_some_and(|value| value == "explicit"))
        );
        assert!(
            matches!(&resolved[2].transport, UserMcpTransport::Http { headers, .. } if headers.is_empty())
        );
    }
}
