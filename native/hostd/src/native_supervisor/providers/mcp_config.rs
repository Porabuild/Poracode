//! MCP server settings in each provider's own format.

use super::*;

/// How long a client waits for one call to a built-in server. The host keeps
/// working after a client gives up, so this stays above every bounded wait, as
/// `appControlsMcpTiming.ts` does. A delegated run is one long call.
pub(crate) fn builtin_mcp_timeout_ms(name: &str) -> u64 {
    match name {
        "poracode" => (crate::app_controls::THREAD_WAIT_MAX_SECONDS + 60) * 1_000,
        "crossagents" => 600_000,
        _ => 30_000,
    }
}

/// Whether an agent may call a built-in server's tools without asking first.
/// A delegated agent never gets more access than its parent has.
pub(crate) fn builtin_mcp_is_approved(name: &str) -> bool {
    name == "crossagents"
}

/// Agents that reach the host's loopback, so their saved servers' sign-ins can
/// stay behind the host's relay. The others are handed a current token.
pub(crate) fn relays_mcp_oauth(provider_id: &str) -> bool {
    matches!(provider_id, "claude" | "codex" | "devin" | "grok")
}

pub(crate) fn builtin_mcp_http(server: &McpServer) -> Result<(&str, &str, &str), String> {
    let McpServer::Http { name, url, headers } = server else {
        return Err("Unsupported built-in MCP server.".to_owned());
    };
    if !matches!(
        name.as_str(),
        "computer_use" | "browser" | "chrome" | "poracode" | "crossagents"
    ) || headers.len() != 1
        || !headers[0].name.eq_ignore_ascii_case("authorization")
    {
        return Err("Invalid built-in MCP server.".to_owned());
    }
    let token = headers[0]
        .value
        .strip_prefix("Bearer ")
        .filter(|token| !token.is_empty() && !token.chars().any(char::is_control))
        .ok_or_else(|| "Invalid built-in MCP authorization.".to_owned())?;
    let parsed = Url::parse(url).map_err(|_| "Invalid built-in MCP endpoint.".to_owned())?;
    let port = parsed
        .port()
        .ok_or_else(|| "Invalid built-in MCP endpoint.".to_owned())?;
    if url != &format!("http://127.0.0.1:{port}/mcp") || port == 0 {
        return Err("Invalid built-in MCP endpoint.".to_owned());
    }
    Ok((name, url, token))
}

pub(crate) fn codex_builtin_mcp_config(
    servers: &[McpServer],
    relay: Option<&str>,
    files: &mut Vec<super::super::private_mcp::PrivateMcpFile>,
) -> Result<(Option<Value>, BTreeMap<String, String>), String> {
    let mut config = serde_json::Map::new();
    let mut env = BTreeMap::new();
    let mut names = BTreeSet::new();
    let scope = Uuid::new_v4().simple().to_string();
    for server in servers {
        let (name, url, token) = builtin_mcp_http(server)?;
        if !names.insert(name) {
            return Err("Conflicting built-in MCP server names.".to_owned());
        }
        let key = format!("mcp_servers.poracode_{name}_{}", &scope[..16]);
        if name == "computer_use" {
            let relay = match relay {
                Some(path) => path.to_owned(),
                None => super::super::mcp::launch_relay_path()?,
            };
            let envelope = json!({
                "version": 1, "kind": "httpRelay", "url": url,
                "headers": {"Authorization": format!("Bearer {token}")},
                "timeoutMs": 30000, "disabledTools": []
            });
            let encoded = URL_SAFE_NO_PAD.encode(envelope.to_string());
            if encoded.len() > 1024 * 1024 {
                return Err("MCP relay configuration exceeds the 1 MiB launch limit.".into());
            }
            let file = super::super::private_mcp::PrivateMcpFile::stage(encoded.as_bytes())?;
            let path = file.path().to_str().ok_or("Invalid private MCP path.")?;
            config.insert(
                key,
                json!({
                    "command": relay, "args": ["--launch-file", path],
                    "tool_timeout_sec": 30, "startup_timeout_sec": 30
                }),
            );
            files.push(file);
            continue;
        }
        let env_var = format!(
            "PORACODE_{}_{}_TOKEN",
            name.to_uppercase(),
            scope.to_uppercase()
        );
        let mut entry = json!({
            "url": url,
            "bearer_token_env_var": env_var,
            "tool_timeout_sec": builtin_mcp_timeout_ms(name) / 1000,
            "startup_timeout_sec": 30
        });
        if builtin_mcp_is_approved(name) {
            entry["default_tools_approval_mode"] = json!("approve");
        }
        config.insert(key, entry);
        env.insert(env_var, token.to_owned());
    }
    Ok(((!config.is_empty()).then_some(Value::Object(config)), env))
}

pub(super) fn require_unrestricted_mcp(servers: &[UserMcpServer]) -> Result<(), String> {
    if servers
        .iter()
        .any(|server| !server.disabled_tools.is_empty())
    {
        return Err("MCP tool restrictions are not supported by this provider.".to_owned());
    }
    Ok(())
}

/// A key no Codex config has. Codex merges a launch's server into its own one of
/// the same name, and a mix of the two would not start.
fn codex_alias(server: &UserMcpServer) -> String {
    let digest = crate::auth::sha256_hex(&json!([server.name, server.id]).to_string());
    let label: String = server
        .name
        .chars()
        .filter(char::is_ascii_alphanumeric)
        .take(12)
        .collect();
    format!("mcp_servers.poracode_{label}_{}", &digest[..16])
}

/// Gives a launch's servers the names the user knows: prompts, skills, rows and
/// permission requests use them. A server Codex has too keeps its alias, and
/// Codex's own copy is off for this launch. `own` are the names Codex has.
pub(crate) fn use_codex_names(
    config: &mut Option<Value>,
    users: &[UserMcpServer],
    own: &BTreeSet<String>,
) {
    let Some(entries) = config.as_mut().and_then(Value::as_object_mut) else {
        return;
    };
    let names: Vec<(String, String)> = entries
        .keys()
        .filter_map(|alias| {
            let name = match users.iter().find(|server| codex_alias(server) == *alias) {
                Some(server) => server.settings_name(),
                None => {
                    let built_in = alias.strip_prefix("mcp_servers.poracode_")?;
                    built_in.rsplit_once('_')?.0.to_owned()
                }
            };
            Some((alias.clone(), name))
        })
        .collect();
    for (alias, name) in names {
        let key = format!("mcp_servers.{name}");
        if own.contains(&name) {
            entries.insert(key, json!({"enabled": false}));
        } else if !entries.contains_key(&key)
            && let Some(entry) = entries.remove(&alias)
        {
            entries.insert(key, entry);
        }
    }
}

/// The servers in Codex's effective configuration, from `config/read`.
pub(super) fn codex_own_servers(response: &Value) -> Option<BTreeSet<String>> {
    let config = response["config"].as_object()?;
    let servers = config
        .get("mcp_servers")
        .or_else(|| config.get("mcpServers"));
    Some(
        servers
            .and_then(Value::as_object)
            .map(|servers| servers.keys().cloned().collect())
            .unwrap_or_default(),
    )
}

pub(crate) fn codex_user_mcp_config(
    servers: &[UserMcpServer],
) -> Result<(Option<Value>, BTreeMap<String, String>), String> {
    require_unrestricted_mcp(servers)?;
    let mut overrides = serde_json::Map::new();
    let mut env = BTreeMap::new();
    let scope = Uuid::new_v4().simple().to_string().to_uppercase();
    for (index, server) in servers.iter().enumerate() {
        let key = codex_alias(server);
        let timeout = server.timeout_ms.div_ceil(1000);
        let mut config = json!({"tool_timeout_sec": timeout, "startup_timeout_sec": timeout});
        if server.approval_mode == Some(super::super::user_mcp::McpApprovalMode::Approve) {
            config["default_tools_approval_mode"] = json!("approve");
        }
        match &server.transport {
            UserMcpTransport::Stdio {
                command,
                args,
                env,
                cwd,
            } => {
                config["command"] = json!(command);
                config["args"] = json!(args);
                config["env"] = json!(env);
                if let Some(cwd) = cwd {
                    config["cwd"] = json!(cwd);
                }
            }
            UserMcpTransport::Http { url, headers } | UserMcpTransport::Sse { url, headers } => {
                config["url"] = json!(url);
                let mut env_headers = serde_json::Map::new();
                for (header_index, (name, value)) in headers.iter().enumerate() {
                    let env_var = format!("PORACODE_MCP_{scope}_{index}_{header_index}_TOKEN");
                    if name.eq_ignore_ascii_case("authorization")
                        && let Some(token) = value
                            .strip_prefix("Bearer ")
                            .filter(|token| !token.is_empty())
                    {
                        config["bearer_token_env_var"] = json!(env_var);
                        env.insert(env_var, token.to_owned());
                    } else {
                        env_headers.insert(name.clone(), json!(env_var));
                        env.insert(env_var, value.clone());
                    }
                }
                if !env_headers.is_empty() {
                    config["env_http_headers"] = Value::Object(env_headers);
                }
            }
        }
        overrides.insert(key, config);
    }
    Ok((
        (!overrides.is_empty()).then_some(Value::Object(overrides)),
        env,
    ))
}

pub(super) fn acp_user_mcp_servers(servers: &[UserMcpServer]) -> Result<Vec<McpServer>, String> {
    require_unrestricted_mcp(servers)?;
    servers
        .iter()
        .map(|server| {
            let name = server.settings_name();
            let headers = |headers: &BTreeMap<String, String>| {
                headers
                    .iter()
                    .map(|(name, value)| HttpHeader {
                        name: name.clone(),
                        value: value.clone(),
                    })
                    .collect()
            };
            match &server.transport {
                UserMcpTransport::Stdio {
                    command,
                    args,
                    env,
                    cwd,
                } => {
                    if cwd.is_some() {
                        return Err(
                            "MCP stdio working directories are unsupported by ACP.".to_owned()
                        );
                    }
                    Ok(McpServer::Stdio {
                        name,
                        command: command.clone(),
                        args: args.clone(),
                        env: env
                            .iter()
                            .map(|(name, value)| EnvVariable {
                                name: name.clone(),
                                value: value.clone(),
                            })
                            .collect(),
                    })
                }
                UserMcpTransport::Http {
                    url,
                    headers: values,
                } => Ok(McpServer::Http {
                    name,
                    url: url.clone(),
                    headers: headers(values),
                }),
                UserMcpTransport::Sse {
                    url,
                    headers: values,
                } => Ok(McpServer::Sse {
                    name,
                    url: url.clone(),
                    headers: headers(values),
                }),
            }
        })
        .collect()
}

pub(super) fn apply_codex_mcp(config: &mut Option<Value>, servers: &Option<Value>) {
    if let Some(servers) = servers {
        let config = config.get_or_insert_with(|| json!({}));
        if let Some(servers) = servers.as_object() {
            for (key, value) in servers {
                config[key] = value.clone();
            }
        }
    }
}
