//! CLIs whose saved choices live in a service of their own: the launch starts
//! it, sets the session up, and keeps it for as long as the terminal.

use std::collections::BTreeMap;

use poracode_supervisor::acp_client::McpServer;
use serde_json::Value;

use super::super::ExecdPipeWriter;
use super::TerminalState;
use crate::native_supervisor::execd_client::ExecdClient;
use crate::native_supervisor::user_mcp::UserMcpServer;
use crate::native_supervisor::wsl_launch::WslTarget;

/// A running service the CLI connects to. Dropping it asks it to stop.
pub(crate) struct TerminalCompanion(ExecdPipeWriter);

impl TerminalCompanion {
    pub(super) fn new(process: ExecdPipeWriter) -> Self {
        Self(process)
    }

    /// Ask it to stop without waiting, which is safe in an executor callback.
    pub(crate) fn request_stop(&self) {
        let _ = self.0.handle.request_close();
    }

    /// Stop it and wait until it is gone.
    pub(crate) fn stop(&self) {
        let _ = self.0.close();
    }
}

impl Drop for TerminalCompanion {
    fn drop(&mut self) {
        self.request_stop();
    }
}

/// What a launch knows before the CLI's command line is composed.
pub(crate) struct TerminalPreparation<'a> {
    pub(crate) execd: &'a ExecdClient,
    pub(crate) thread_id: &'a str,
    pub(crate) command: &'a str,
    pub(crate) cwd: &'a str,
    pub(crate) wsl: Option<WslTarget>,
    /// The environment the CLI will get.
    pub(crate) env: BTreeMap<String, String>,
    /// The thread's saved composer config.
    pub(crate) config: &'a Value,
    /// The host's own and the saved MCP servers this launch carries.
    pub(crate) mcp_builtins: &'a [McpServer],
    pub(crate) mcp_users: &'a [UserMcpServer],
    /// The session to resume, when the thread has one.
    pub(crate) session_id: Option<&'a str>,
}

/// A session that already carries the saved choices.
pub(crate) struct PreparedTerminal {
    pub(crate) session_id: String,
    /// First on the command line.
    pub(crate) args: Vec<String>,
    pub(crate) env: BTreeMap<String, String>,
    pub(crate) companion: TerminalCompanion,
    /// Set when the service announces what the CLI is doing.
    pub(crate) watch: Option<TerminalWatchFn>,
}

/// Receives each state the service announces.
pub(crate) type TerminalReport = Box<dyn Fn(TerminalState) + Send>;

/// Follows the service, from a thread of its own, until the service stops.
pub(crate) type TerminalWatchFn = Box<dyn FnOnce(TerminalReport)>;

/// A failure fails the launch: the CLI never opens without the saved choices.
pub(crate) type TerminalPrepareFn = fn(TerminalPreparation<'_>) -> Result<PreparedTerminal, String>;
