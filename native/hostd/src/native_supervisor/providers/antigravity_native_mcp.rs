//! Antigravity reads MCP servers from `~/.gemini/config/mcp_config.json`
//! (JSONC). Native installs only; a distribution's copy is not managed.

use std::path::PathBuf;

use serde_json::{Value, json};

use crate::native_supervisor::mcp::native_setup::{
    ConfigFormat, ConfigLocation, DEFAULT_TIMEOUT_MS, JsonFormat, NativeMcpSupport, config_file,
};
use crate::native_supervisor::user_mcp::{UserMcpServer, UserMcpTransport};

pub(super) const NATIVE_MCP: NativeMcpSupport = NativeMcpSupport {
    config_path,
    format: ConfigFormat::Json(JsonFormat {
        comments: true,
        tables: &["mcpServers"],
        defaults: &[],
    }),
    entry,
    profiles: None,
};

fn config_path(location: &ConfigLocation<'_>) -> Option<PathBuf> {
    if location.distro.is_some() {
        return None;
    }
    config_file(
        &location.user_home()?,
        &[".gemini", "config", "mcp_config.json"],
    )
}

fn entry(server: &UserMcpServer) -> Result<Value, &'static str> {
    if server.timeout_ms != DEFAULT_TIMEOUT_MS {
        return Err("Custom timeouts are not supported by native setup");
    }
    if !server.disabled_tools.is_empty() {
        return Err("Tool restrictions are not supported by native setup");
    }
    match &server.transport {
        UserMcpTransport::Stdio { cwd: Some(_), .. } => {
            Err("Working directory is not supported by native setup")
        }
        UserMcpTransport::Stdio {
            command, args, env, ..
        } => Ok(json!({ "command": command, "args": args, "env": env })),
        UserMcpTransport::Sse { .. } => Err("SSE is not supported by native setup"),
        UserMcpTransport::Http { url, headers } => {
            Ok(json!({ "serverUrl": url, "headers": headers }))
        }
    }
}

#[cfg(test)]
#[allow(clippy::expect_used)]
mod tests {
    use std::path::Path;

    use super::super::native_mcp_support::test_support::{self, http, server, sse, stdio};
    use super::*;

    #[test]
    fn writes_server_url_entries() {
        let server = server(
            DEFAULT_TIMEOUT_MS,
            http("https://example.test/mcp", &[("Authorization", "fixture")]),
        );
        assert_eq!(
            entry(&server),
            Ok(json!({
                "serverUrl": "https://example.test/mcp",
                "headers": { "Authorization": "fixture" },
            }))
        );
    }

    #[test]
    fn refuses_unsupported_options() {
        let mut restricted = server(DEFAULT_TIMEOUT_MS, stdio(None));
        restricted.disabled_tools = vec!["write".to_owned()];
        for server in [
            restricted,
            server(45_000, stdio(None)),
            server(DEFAULT_TIMEOUT_MS, stdio(Some("/fixture"))),
            server(DEFAULT_TIMEOUT_MS, sse("https://example.test/events")),
        ] {
            assert!(
                entry(&server)
                    .expect_err("refused")
                    .contains("not supported")
            );
        }
    }

    #[test]
    fn manages_the_native_config_only() {
        let home = tempfile::tempdir().expect("home");
        let variables: &[(&str, &Path)] = &[("HOME", home.path())];
        assert_eq!(
            test_support::config_path(&NATIVE_MCP, false, None, variables),
            Some(home.path().join(".gemini/config/mcp_config.json"))
        );
        assert_eq!(
            test_support::config_path(&NATIVE_MCP, false, Some("Ubuntu"), variables),
            None
        );
    }
}
