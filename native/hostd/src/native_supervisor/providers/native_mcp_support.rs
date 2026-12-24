//! Which agents offer to copy saved MCP servers into their own config file.
//! Each describes its file and entry format in `<kind>_native_mcp.rs`.

use crate::native_supervisor::mcp::native_setup::NativeMcpSupport;

pub(crate) fn native_mcp_support(driver: &str) -> Option<&'static NativeMcpSupport> {
    match driver {
        "antigravity" => Some(&super::antigravity_native_mcp::NATIVE_MCP),
        "fx" => Some(&super::fx_native_mcp::NATIVE_MCP),
        "grok" => Some(&super::grok_native_mcp::NATIVE_MCP),
        "kimi" => Some(&super::kimi_native_mcp::NATIVE_MCP),
        "muse" => Some(&super::muse_native_mcp::NATIVE_MCP),
        _ => None,
    }
}

/// Fixtures shared by the agents' own tests.
#[cfg(test)]
pub(super) mod test_support {
    use std::collections::BTreeMap;
    use std::path::{Path, PathBuf};

    use crate::native_supervisor::mcp::native_setup::{ConfigLocation, NativeMcpSupport};
    use crate::native_supervisor::user_mcp::{UserMcpServer, UserMcpTransport};

    pub(crate) fn map(entries: &[(&str, &str)]) -> BTreeMap<String, String> {
        entries
            .iter()
            .map(|(key, value)| ((*key).to_owned(), (*value).to_owned()))
            .collect()
    }

    pub(crate) fn server(timeout_ms: u64, transport: UserMcpTransport) -> UserMcpServer {
        UserMcpServer {
            id: "proof".to_owned(),
            name: "proof".to_owned(),
            timeout_ms,
            disabled_tools: Vec::new(),
            approval_mode: None,
            transport,
        }
    }

    pub(crate) fn stdio(cwd: Option<&str>) -> UserMcpTransport {
        UserMcpTransport::Stdio {
            command: "node".to_owned(),
            args: Vec::new(),
            env: BTreeMap::new(),
            cwd: cwd.map(str::to_owned),
        }
    }

    pub(crate) fn http(url: &str, headers: &[(&str, &str)]) -> UserMcpTransport {
        UserMcpTransport::Http {
            url: url.to_owned(),
            headers: map(headers),
        }
    }

    pub(crate) fn sse(url: &str) -> UserMcpTransport {
        UserMcpTransport::Sse {
            url: url.to_owned(),
            headers: BTreeMap::new(),
        }
    }

    /// The config path on a host with only these variables set.
    pub(crate) fn config_path(
        support: &NativeMcpSupport,
        windows: bool,
        distro: Option<&str>,
        variables: &[(&str, &Path)],
    ) -> Option<PathBuf> {
        (support.config_path)(&ConfigLocation {
            distro,
            profile: None,
            data_root: Path::new("unused"),
            windows,
            variable: &|name| {
                variables
                    .iter()
                    .find(|(known, _)| *known == name)
                    .map(|(_, value)| value.to_string_lossy().into_owned())
            },
            wsl_home: &|_| None,
        })
    }
}
