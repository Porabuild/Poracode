//! Handing a launch's MCP servers and status hooks to CLIs, each in its own
//! configuration shape.

use std::collections::{BTreeMap, BTreeSet};

use poracode_supervisor::acp_client::McpServer;
use serde_json::{Map, Value, json};

use crate::native_supervisor::private_mcp::PrivateMcpFile;
use crate::native_supervisor::user_mcp::{UserMcpServer, UserMcpTransport};

/// What one launch has to connect its CLI to.
pub(crate) struct TerminalAttach<'a> {
    pub(crate) builtins: &'a [McpServer],
    pub(crate) users: &'a mut Vec<UserMcpServer>,
    /// Private files that live as long as the terminal.
    pub(crate) files: &'a mut Vec<PrivateMcpFile>,
    /// The CLI about to be launched.
    pub(crate) command: &'a str,
    /// The thread's saved composer config.
    pub(crate) config: &'a Value,
    /// Set when the CLI can report its state to this host.
    pub(crate) hooks: Option<&'a HookCommand>,
}

/// The packaged forwarder that reports one hook event to the host.
pub(crate) struct HookCommand(String);

impl HookCommand {
    pub(crate) fn new(binary: &str, spec: &str) -> Self {
        let quote = |value: &str| {
            if cfg!(windows) {
                format!("\"{value}\"")
            } else {
                format!("'{}'", value.replace('\'', r"'\''"))
            }
        };
        Self(format!("{} --config {}", quote(binary), quote(spec)))
    }

    /// The command line a CLI runs for `event`.
    pub(super) fn run(&self, event: &str) -> String {
        format!("{} {event}", self.0)
    }
}

/// Arguments and environment that carry them.
pub(crate) type TerminalAttachment = (Vec<String>, BTreeMap<String, String>);

pub(crate) type TerminalAttachFn = fn(TerminalAttach<'_>) -> Result<TerminalAttachment, String>;

impl TerminalAttach<'_> {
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

/// The server shape of Gemini's settings, which its forks share. Streamable
/// HTTP is `httpUrl`; `url` means SSE.
pub(super) fn gemini_servers(servers: Vec<UserMcpServer>) -> Map<String, Value> {
    servers
        .into_iter()
        .map(|server| {
            let mut entry = match &server.transport {
                UserMcpTransport::Stdio {
                    command,
                    args,
                    env,
                    cwd,
                } => {
                    let mut entry = json!({ "command": command, "args": args, "env": env });
                    if let Some(cwd) = cwd {
                        entry["cwd"] = json!(cwd);
                    }
                    entry
                }
                UserMcpTransport::Http { url, headers } => {
                    json!({ "httpUrl": url, "headers": headers })
                }
                UserMcpTransport::Sse { url, headers } => {
                    json!({ "url": url, "headers": headers })
                }
            };
            entry["timeout"] = server.timeout_ms.into();
            (server.name, entry)
        })
        .collect()
}
