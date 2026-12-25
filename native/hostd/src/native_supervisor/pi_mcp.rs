use std::collections::BTreeMap;
use std::path::PathBuf;

use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use poracode_supervisor::acp_client::McpServer;
use serde_json::{Value, json};

use super::private_mcp::PrivateMcpFile;
use super::user_mcp::{UserMcpServer, UserMcpTransport};

/// The packaged extension `name` that a CLI loads to reach MCP servers.
pub(super) fn helper_path(name: &str) -> Result<String, String> {
    let root = std::env::var_os("PORACODE_WSL_HELPERS_DIR")
        .map(PathBuf::from)
        .or_else(|| {
            let exe = std::env::current_exe().ok()?;
            crate::packaged_assets::helpers_dir(Some(&exe), None)
        });
    root.map(|root| root.join(name))
        .filter(|path| path.is_absolute() && path.is_file())
        .and_then(|path| path.into_os_string().into_string().ok())
        .ok_or_else(|| format!("Packaged MCP extension {name} is unavailable."))
}

fn server_payload(servers: &[McpServer], users: &[UserMcpServer]) -> Vec<Value> {
    let mut payload = Vec::new();
    for server in servers {
        let (name, transport) = match server {
            McpServer::Stdio {
                name,
                command,
                args,
                env,
            } => (
                name,
                json!({"type":"stdio", "command":command, "args":args,
                    "env":env.iter().map(|entry| (entry.name.clone(), entry.value.clone())).collect::<BTreeMap<_, _>>() }),
            ),
            McpServer::Http { name, url, headers } | McpServer::Sse { name, url, headers } => (
                name,
                json!({"type":if matches!(server, McpServer::Http { .. }) {"http"} else {"sse"},
                    "url":url, "headers":headers.iter().map(|entry| (entry.name.clone(), entry.value.clone())).collect::<BTreeMap<_, _>>() }),
            ),
        };
        payload.push(json!({"id":name, "name":name,
            "timeoutMs":super::providers::builtin_mcp_timeout_ms(name), "transport":transport}));
    }
    for server in users {
        let transport = match &server.transport {
            UserMcpTransport::Stdio {
                command,
                args,
                env,
                cwd,
            } => {
                let mut value = json!({"type":"stdio", "command":command, "args":args, "env":env});
                if let Some(cwd) = cwd {
                    value["cwd"] = json!(cwd);
                }
                value
            }
            UserMcpTransport::Http { url, headers } | UserMcpTransport::Sse { url, headers } => {
                json!({"type":if matches!(server.transport, UserMcpTransport::Http { .. }) {"http"} else {"sse"},
                    "url":url, "headers":headers})
            }
        };
        payload.push(
            json!({"id":server.id, "name":server.name, "timeoutMs":server.timeout_ms,
            "disabledTools":server.disabled_tools, "transport":transport}),
        );
    }
    payload
}

fn stage_payload(payload: &Value, files: &mut Vec<PrivateMcpFile>) -> Result<PathBuf, String> {
    let encoded = URL_SAFE_NO_PAD.encode(payload.to_string());
    if encoded.len() > 4 * 1024 * 1024 {
        return Err("Pi MCP configuration exceeds the 4 MiB limit.".to_owned());
    }
    let file = PrivateMcpFile::stage(encoded.as_bytes())?;
    let path = file.path().to_owned();
    files.push(file);
    Ok(path)
}

pub(super) fn pi_mcp_launch(
    servers: &[McpServer],
    users: &[UserMcpServer],
    files: &mut Vec<PrivateMcpFile>,
) -> Result<(Vec<String>, BTreeMap<String, String>), String> {
    if servers.is_empty() && users.is_empty() {
        return Ok((Vec::new(), BTreeMap::new()));
    }
    let path = helper_path("pi-mcp-extension.mjs")?;
    let payload = json!({"version":1, "servers":server_payload(servers, users)});
    let config = stage_payload(&payload, files)?;
    let config = config
        .to_str()
        .ok_or("Pi MCP configuration path is not valid UTF-8.")?;
    Ok((
        vec!["--extension".to_owned(), path],
        BTreeMap::from([("PORACODE_PI_MCP_FILE".to_owned(), config.to_owned())]),
    ))
}

#[cfg(test)]
#[allow(clippy::expect_used)]
mod tests {
    use super::*;

    #[test]
    fn staged_payload_is_bounded_and_removed_on_drop() {
        let payload = json!({"token":"private-fixture"});
        let mut files = Vec::new();
        let path = stage_payload(&payload, &mut files).expect("stage");
        let encoded = std::fs::read(&path).expect("read");
        let decoded = URL_SAFE_NO_PAD.decode(encoded).expect("decode");
        assert_eq!(
            serde_json::from_slice::<Value>(&decoded).expect("parse"),
            payload
        );
        assert!(path.exists());
        drop(files);
        assert!(!path.exists());

        let mut files = Vec::new();
        let oversized = json!("x".repeat(4 * 1024 * 1024));
        assert!(stage_payload(&oversized, &mut files).is_err());
        assert!(files.is_empty());
    }

    #[test]
    fn pi_waits_for_slow_app_controls_calls() {
        let servers = [McpServer::Http {
            name: "poracode".into(),
            url: "http://127.0.0.1:1234/mcp".into(),
            headers: Vec::new(),
        }];
        assert_eq!(server_payload(&servers, &[])[0]["timeoutMs"], 1_860_000);
    }

    #[test]
    fn pi_payload_preserves_transports_and_tool_restrictions() {
        let servers = [McpServer::Http {
            name: "computer_use".into(),
            url: "http://127.0.0.1/mcp".into(),
            headers: vec![poracode_supervisor::acp_client::HttpHeader {
                name: "Authorization".into(),
                value: "Bearer fixture".into(),
            }],
        }];
        let users = [UserMcpServer {
            id: "docs".into(),
            name: "docs".into(),
            timeout_ms: 1234,
            disabled_tools: vec!["write".into()],
            approval_mode: None,
            transport: UserMcpTransport::Stdio {
                command: "fixture".into(),
                args: vec!["arg".into()],
                env: BTreeMap::from([("TOKEN".into(), "fixture".into())]),
                cwd: Some("/tmp".into()),
            },
        }];
        let payload = server_payload(&servers, &users);
        assert_eq!(
            payload[0]["transport"]["headers"]["Authorization"],
            "Bearer fixture"
        );
        assert_eq!(payload[1]["transport"]["cwd"], "/tmp");
        assert_eq!(payload[1]["disabledTools"], json!(["write"]));
        assert_eq!(payload[1]["timeoutMs"], 1234);
    }
}
