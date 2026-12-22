//! Handing a launch's MCP servers to CLIs, each in its own configuration
//! shape.

use std::collections::{BTreeMap, BTreeSet};

use poracode_supervisor::acp_client::McpServer;

use crate::native_supervisor::private_mcp::PrivateMcpFile;
use crate::native_supervisor::user_mcp::{UserMcpServer, UserMcpTransport};

/// What one launch has to connect its CLI to.
pub(crate) struct TerminalMcp<'a> {
    pub(crate) builtins: &'a [McpServer],
    pub(crate) users: &'a mut Vec<UserMcpServer>,
    /// Private files that live as long as the terminal.
    pub(crate) files: &'a mut Vec<PrivateMcpFile>,
    /// The CLI about to be launched.
    pub(crate) command: &'a str,
}

/// Arguments and environment that carry the servers.
pub(crate) type TerminalMcpArgs = (Vec<String>, BTreeMap<String, String>);

pub(crate) type TerminalMcpFn = fn(TerminalMcp<'_>) -> Result<TerminalMcpArgs, String>;

impl TerminalMcp<'_> {
    /// Built-in and saved servers in one shape, with unique names.
    pub(super) fn servers(&self) -> Result<Vec<UserMcpServer>, String> {
        let builtins = self.builtins.iter().map(|server| {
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
            UserMcpServer {
                id: name.clone(),
                name: name.clone(),
                timeout_ms: 30_000,
                disabled_tools: Vec::new(),
                approval_mode: None,
                transport,
            }
        });
        let servers: Vec<_> = builtins.chain(self.users.iter().cloned()).collect();
        let mut names = BTreeSet::new();
        if servers
            .iter()
            .any(|server| !names.insert(server.name.as_str()))
        {
            return Err("Duplicate MCP server name.".to_owned());
        }
        Ok(servers)
    }

    /// Write a private configuration file and return its path.
    pub(super) fn stage(&mut self, contents: &str) -> Result<String, String> {
        let file = PrivateMcpFile::stage(contents.as_bytes())?;
        let path = file
            .path()
            .to_str()
            .ok_or("MCP configuration path is not valid UTF-8.")?
            .to_owned();
        self.files.push(file);
        Ok(path)
    }
}

/// Move secret values into the CLI's environment and return `${VAR}`
/// references for its configuration.
pub(super) fn env_references(
    env: &mut BTreeMap<String, String>,
    values: &BTreeMap<String, String>,
) -> BTreeMap<String, String> {
    values
        .iter()
        .map(|(key, value)| {
            let variable = format!("PORACODE_MCP_VALUE_{}", env.len());
            env.insert(variable.clone(), value.clone());
            (key.clone(), format!("${{{variable}}}"))
        })
        .collect()
}
