//! Muse reads MCP servers from `muse/settings.json` under the XDG config home.
//! POSIX only: the settings location on Windows is not confirmed.

use std::path::PathBuf;

use serde_json::{Value, json};

use crate::native_supervisor::mcp::native_setup::{
    ConfigFormat, ConfigLocation, DEFAULT_TIMEOUT_MS, JsonFormat, NativeMcpSupport, config_file,
};
use crate::native_supervisor::user_mcp::{UserMcpServer, UserMcpTransport};

pub(super) const NATIVE_MCP: NativeMcpSupport = NativeMcpSupport {
    config_path,
    format: ConfigFormat::Json(JsonFormat {
        comments: false,
        tables: &["mcpServers"],
        defaults: &[("schema_version", 1)],
    }),
    entry,
    profiles: None,
};

fn config_path(location: &ConfigLocation<'_>) -> Option<PathBuf> {
    if location.windows || location.distro.is_some() {
        return None;
    }
    match location.var("XDG_CONFIG_HOME") {
        Some(config) => config_file(&config, &["muse", "settings.json"]),
        None => config_file(
            &location.user_home()?,
            &[".config", "muse", "settings.json"],
        ),
    }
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
        } => Ok(json!({
            "enabled": true,
            "transport": "stdio",
            "command": command,
            "args": args,
            "env": env,
            "framing": "line_delimited_json",
        })),
        UserMcpTransport::Sse { .. } => Err("SSE is not supported by native setup"),
        UserMcpTransport::Http { url, headers } => Ok(json!({
            "enabled": true,
            "transport": "streamable_http",
            "url": url,
            "headers": headers,
        })),
    }
}

#[cfg(test)]
#[allow(clippy::expect_used)]
mod tests {
    use std::path::Path;

    use super::super::native_mcp_support::test_support::{self, http, server, sse, stdio};
    use super::*;

    #[test]
    fn writes_direct_command_and_native_framing() {
        assert_eq!(
            entry(&server(DEFAULT_TIMEOUT_MS, stdio(None))),
            Ok(json!({
                "enabled": true,
                "transport": "stdio",
                "command": "node",
                "args": [],
                "env": {},
                "framing": "line_delimited_json",
            }))
        );
        let http = entry(&server(
            DEFAULT_TIMEOUT_MS,
            http("https://example.test/mcp", &[]),
        ))
        .expect("http");
        assert_eq!(http["transport"], "streamable_http");
    }

    #[test]
    fn refuses_unrepresentable_options() {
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
    fn offers_setup_on_posix_only() {
        let home = tempfile::tempdir().expect("home");
        let variables: &[(&str, &Path)] = &[("HOME", home.path())];
        assert_eq!(
            test_support::config_path(&NATIVE_MCP, false, None, variables),
            Some(
                home.path()
                    .join(".config")
                    .join("muse")
                    .join("settings.json")
            )
        );
        let xdg = home.path().join("xdg");
        assert_eq!(
            test_support::config_path(&NATIVE_MCP, false, None, &[("XDG_CONFIG_HOME", &xdg)]),
            Some(xdg.join("muse").join("settings.json"))
        );
        for (windows, distro) in [(true, None), (true, Some("Ubuntu"))] {
            assert_eq!(
                test_support::config_path(&NATIVE_MCP, windows, distro, variables),
                None
            );
        }
    }
}
