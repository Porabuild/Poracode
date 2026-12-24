//! Grok Build reads MCP servers from `config.toml` in its home. The default
//! account is managed natively only; a profile has its own home, on this
//! computer or in a distribution.

use std::path::PathBuf;

use serde_json::{Value, json};

use crate::native_supervisor::mcp::native_setup::{
    ConfigFormat, ConfigLocation, NativeMcpSupport, TomlFormat, config_file,
};
use crate::native_supervisor::sessions::managed_profile_home;
use crate::native_supervisor::user_mcp::{UserMcpServer, UserMcpTransport};
use crate::native_supervisor::wsl::location_unc_path;

pub(super) const NATIVE_MCP: NativeMcpSupport = NativeMcpSupport {
    config_path,
    format: ConfigFormat::Toml(TomlFormat {
        table: "mcp_servers",
    }),
    entry,
    profiles: Some(&super::grok_profile::PROFILE),
};

const CONFIG: &str = "config.toml";

fn config_path(location: &ConfigLocation<'_>) -> Option<PathBuf> {
    match (location.profile, location.distro) {
        (None, None) => match location.var("GROK_HOME") {
            Some(home) => config_file(&home, &[CONFIG]),
            None => config_file(&location.user_home()?, &[".grok", CONFIG]),
        },
        (None, Some(_)) => None,
        (Some(id), None) => {
            let env = super::grok_profile::probe_env(location.data_root, id).ok()?;
            config_file(env.get("GROK_HOME")?, &[CONFIG])
        }
        (Some(id), Some(distro)) => {
            let owned = managed_profile_home(location.data_root, "grok", id).ok()?;
            let home = (location.wsl_home)(distro).filter(|home| home.starts_with('/'))?;
            let inside = format!(
                "{}/{}/{CONFIG}",
                home.trim_end_matches('/'),
                owned.strip_prefix("~/")?
            );
            Some(location_unc_path(distro, &inside).into())
        }
    }
}

fn entry(server: &UserMcpServer) -> Result<Value, &'static str> {
    if !server.disabled_tools.is_empty() {
        return Err("Tool restrictions are not supported by native setup");
    }
    match server.transport {
        UserMcpTransport::Sse { .. } => return Err("SSE is not supported by native setup"),
        UserMcpTransport::Stdio { cwd: Some(_), .. } => {
            return Err("Working directory is not supported by native setup");
        }
        _ => {}
    }
    let mut entry = serde_json::to_value(&server.transport)
        .map_err(|_| "This server is not supported by native setup")?;
    if let Some(fields) = entry.as_object_mut() {
        fields.remove("type");
    }
    let seconds = server.timeout_ms.div_ceil(1000);
    entry["startup_timeout_sec"] = json!(seconds);
    entry["tool_timeout_sec"] = json!(seconds);
    Ok(entry)
}

#[cfg(test)]
#[allow(clippy::expect_used)]
mod tests {
    use std::path::Path;

    use super::super::native_mcp_support::test_support::{self, server, sse, stdio};
    use super::*;

    #[test]
    fn rounds_timeouts_up_to_seconds() {
        assert_eq!(
            entry(&server(45_001, stdio(None))),
            Ok(json!({
                "command": "node",
                "args": [],
                "env": {},
                "startup_timeout_sec": 46,
                "tool_timeout_sec": 46,
            }))
        );
    }

    #[test]
    fn refuses_unsupported_restrictions_rather_than_dropping_them() {
        let mut restricted = server(45_000, stdio(None));
        restricted.disabled_tools = vec!["write".to_owned()];
        for server in [
            restricted,
            server(45_000, stdio(Some("/fixture"))),
            server(45_000, sse("https://example.test/events")),
        ] {
            assert!(
                entry(&server)
                    .expect_err("refused")
                    .contains("not supported")
            );
        }
    }

    #[test]
    fn follows_the_default_and_profile_homes() {
        let root = tempfile::tempdir().expect("root");
        let moved = root.path().join("moved");
        assert_eq!(
            test_support::config_path(&NATIVE_MCP, false, None, &[("HOME", root.path())]),
            Some(root.path().join(".grok").join(CONFIG))
        );
        let variables: &[(&str, &Path)] = &[("GROK_HOME", &moved)];
        assert_eq!(
            test_support::config_path(&NATIVE_MCP, false, None, variables),
            Some(moved.join(CONFIG))
        );
        assert_eq!(
            test_support::config_path(&NATIVE_MCP, true, Some("Ubuntu"), variables),
            None
        );

        let profile = |distro| {
            config_path(&ConfigLocation {
                distro,
                profile: Some("work"),
                data_root: root.path(),
                windows: true,
                variable: &|_| None,
                wsl_home: &|_| Some("/home/user".to_owned()),
            })
            .expect("profile config")
        };
        let owned = managed_profile_home(root.path(), "grok", "work").expect("owned");
        let relative = owned.strip_prefix("~/").expect("relative");
        assert!(profile(None).ends_with(Path::new(relative).join(CONFIG)));
        assert_eq!(
            profile(Some("Ubuntu")),
            PathBuf::from(location_unc_path(
                "Ubuntu",
                &format!("/home/user/{relative}/{CONFIG}")
            ))
        );
    }
}
