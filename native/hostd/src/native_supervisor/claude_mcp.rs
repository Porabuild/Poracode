use poracode_supervisor::acp_client::McpServer;
use serde_json::{Value, json};
use std::collections::BTreeMap;

use super::private_mcp::PrivateMcpFile;
use super::providers::builtin_mcp_timeout_ms;
use super::user_mcp::{UserMcpServer, UserMcpTransport};

pub(crate) struct ClaudeMcpConfig;

impl ClaudeMcpConfig {
    pub(crate) fn servers(
        builtins: &[McpServer],
        users: &[UserMcpServer],
    ) -> Result<Value, String> {
        let mut servers = BTreeMap::<String, Value>::new();
        for server in builtins {
            let (name, mut value) = match server {
                McpServer::Stdio {
                    name,
                    command,
                    args,
                    env,
                } => (
                    name,
                    json!({
                        "type": "stdio", "command": command, "args": args,
                        "env": env.iter().map(|e| (e.name.clone(), e.value.clone())).collect::<BTreeMap<_, _>>()
                    }),
                ),
                McpServer::Http { name, url, headers } | McpServer::Sse { name, url, headers } => {
                    let kind = if matches!(server, McpServer::Http { .. }) {
                        "http"
                    } else {
                        "sse"
                    };
                    (
                        name,
                        json!({"type": kind, "url": url,
                            "headers": headers.iter().map(|h| (h.name.clone(), h.value.clone())).collect::<BTreeMap<_, _>>()
                        }),
                    )
                }
            };
            // Without it Claude gives up on a call while the host is still at work.
            value["timeout"] = builtin_mcp_timeout_ms(name).into();
            if servers.insert(name.clone(), value).is_some() {
                return Err("Duplicate Claude MCP server name.".to_owned());
            }
        }
        for server in users {
            if !server.disabled_tools.is_empty() {
                return Err(
                    "Claude native MCP does not support tool restrictions for this server."
                        .to_owned(),
                );
            }
            let value = match &server.transport {
                UserMcpTransport::Stdio {
                    command,
                    args,
                    env,
                    cwd,
                } => {
                    let mut value = json!({"type": "stdio", "command": command, "args": args, "env": env, "timeout": server.timeout_ms});
                    if let Some(cwd) = cwd {
                        value["cwd"] = json!(cwd);
                    }
                    value
                }
                UserMcpTransport::Http { url, headers }
                | UserMcpTransport::Sse { url, headers } => {
                    let kind = if matches!(&server.transport, UserMcpTransport::Http { .. }) {
                        "http"
                    } else {
                        "sse"
                    };
                    json!({"type": kind, "url": url, "headers": headers, "timeout": server.timeout_ms})
                }
            };
            if servers.insert(server.name.clone(), value).is_some() {
                return Err("Duplicate Claude MCP server name.".to_owned());
            }
        }
        Ok(json!(servers))
    }

    pub(crate) fn stage(
        builtins: &[McpServer],
        users: &[UserMcpServer],
    ) -> Result<Option<PrivateMcpFile>, String> {
        let servers = Self::servers(builtins, users)?;
        if servers.as_object().is_some_and(serde_json::Map::is_empty) {
            return Ok(None);
        }
        let contents = json!({"mcpServers": servers}).to_string();
        PrivateMcpFile::stage(contents.as_bytes()).map(Some)
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use super::*;
    use serde_json::Value;

    #[test]
    fn servers_returns_direct_descriptors() {
        let server = McpServer::Http {
            name: "fixture".to_owned(),
            url: "http://127.0.0.1/mcp".to_owned(),
            headers: Vec::new(),
        };
        let servers = ClaudeMcpConfig::servers(&[server], &[]).expect("servers");
        assert_eq!(
            servers,
            json!({"fixture": {"type": "http", "url": "http://127.0.0.1/mcp", "headers": {},
                "timeout": 30_000}})
        );
    }

    #[test]
    fn built_in_servers_wait_as_long_as_their_slowest_tool() {
        let server = |name: &str| McpServer::Http {
            name: name.to_owned(),
            url: "http://127.0.0.1/mcp".to_owned(),
            headers: Vec::new(),
        };
        let names = ["poracode", "crossagents", "browser"];
        let servers = ClaudeMcpConfig::servers(&names.map(server), &[]).expect("servers");
        assert_eq!(servers["poracode"]["timeout"], 1_860_000);
        assert_eq!(servers["crossagents"]["timeout"], 600_000);
        assert_eq!(servers["browser"]["timeout"], 30_000);
    }

    #[test]
    fn stages_private_config_until_retired() {
        let server = McpServer::Http {
            name: "poracode".to_owned(),
            url: "http://127.0.0.1/mcp?thread=fixture".to_owned(),
            headers: vec![poracode_supervisor::acp_client::HttpHeader {
                name: "Authorization".to_owned(),
                value: "Bearer synthetic".to_owned(),
            }],
        };
        let config = ClaudeMcpConfig::stage(&[server], &[])
            .expect("stage")
            .expect("config");
        let path = config.path().to_owned();
        let data: Value =
            serde_json::from_slice(&std::fs::read(&path).expect("read")).expect("json");
        assert_eq!(
            data["mcpServers"]["poracode"]["headers"]["Authorization"],
            "Bearer synthetic"
        );
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                std::fs::metadata(&path).expect("file").permissions().mode() & 0o077,
                0
            );
            assert_eq!(
                std::fs::metadata(path.parent().expect("parent"))
                    .expect("directory")
                    .permissions()
                    .mode()
                    & 0o077,
                0
            );
        }
        drop(config);
        assert!(!path.exists());
        #[cfg(not(unix))]
        assert!(!path.parent().expect("parent").exists());
    }

    #[test]
    fn rejects_unenforceable_restrictions_and_duplicate_names() {
        let user = UserMcpServer {
            id: "fixture".to_owned(),
            name: "fixture".to_owned(),
            timeout_ms: 1000,
            disabled_tools: vec!["write".to_owned()],
            approval_mode: None,
            transport: UserMcpTransport::Http {
                url: "http://127.0.0.1/mcp".to_owned(),
                headers: BTreeMap::new(),
            },
        };
        assert!(ClaudeMcpConfig::stage(&[], std::slice::from_ref(&user)).is_err());
        let mut user = user;
        user.disabled_tools.clear();
        assert!(ClaudeMcpConfig::stage(&[], &[user.clone(), user]).is_err());
    }
}
