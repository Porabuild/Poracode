//! Kimi Code reads MCP servers from `mcp.json` in its home. Native installs
//! only; a distribution's copy is not managed.

use std::path::PathBuf;

use serde_json::{Value, json};

use crate::native_supervisor::mcp::native_setup::{
    ConfigFormat, ConfigLocation, JsonFormat, NativeMcpSupport, config_file,
};
use crate::native_supervisor::user_mcp::{UserMcpServer, UserMcpTransport};

pub(super) const NATIVE_MCP: NativeMcpSupport = NativeMcpSupport {
    config_path,
    format: ConfigFormat::Json(JsonFormat {
        comments: false,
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
    let home = super::kimi_trust::kimi_home(&|name| location.var(name), location.windows)?;
    config_file(home.to_str()?, &["mcp.json"])
}

fn entry(server: &UserMcpServer) -> Result<Value, &'static str> {
    let mut entry = serde_json::to_value(&server.transport)
        .map_err(|_| "This server is not supported by native setup")?;
    if let Some(fields) = entry.as_object_mut() {
        fields.remove("type");
    }
    if matches!(server.transport, UserMcpTransport::Sse { .. }) {
        entry["transport"] = json!("sse");
    }
    entry["startupTimeoutMs"] = json!(server.timeout_ms);
    entry["toolTimeoutMs"] = json!(server.timeout_ms);
    if !server.disabled_tools.is_empty() {
        entry["disabledTools"] = json!(server.disabled_tools);
    }
    Ok(entry)
}

#[cfg(test)]
#[allow(clippy::expect_used)]
mod tests {
    use std::path::Path;

    use super::super::native_mcp_support::test_support::{self, server, sse, stdio};
    use super::*;

    #[test]
    fn keeps_cwd_tool_restrictions_and_timeouts() {
        let mut server = server(45_000, stdio(Some("/fixture")));
        server.disabled_tools = vec!["write".to_owned()];
        assert_eq!(
            entry(&server),
            Ok(json!({
                "command": "node",
                "args": [],
                "env": {},
                "cwd": "/fixture",
                "disabledTools": ["write"],
                "startupTimeoutMs": 45_000,
                "toolTimeoutMs": 45_000,
            }))
        );
    }

    #[test]
    fn marks_sse_explicitly() {
        let entry = entry(&server(45_000, sse("https://example.test/events"))).expect("entry");
        assert_eq!(entry["transport"], "sse");
        assert_eq!(entry["url"], "https://example.test/events");
        assert!(entry.get("type").is_none());
    }

    #[test]
    fn follows_the_kimi_home() {
        let home = tempfile::tempdir().expect("home");
        let moved = home.path().join("moved");
        let base: &[(&str, &Path)] = &[("HOME", home.path())];
        assert_eq!(
            test_support::config_path(&NATIVE_MCP, false, None, base),
            Some(home.path().join(".kimi-code").join("mcp.json"))
        );
        assert_eq!(
            test_support::config_path(&NATIVE_MCP, false, None, &[("KIMI_CODE_HOME", &moved)]),
            Some(moved.join("mcp.json"))
        );
        assert_eq!(
            test_support::config_path(&NATIVE_MCP, false, Some("Ubuntu"), base),
            None
        );
    }
}
