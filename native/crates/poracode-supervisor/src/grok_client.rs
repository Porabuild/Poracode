//! Grok `agent stdio` ACP client (performance-plan Phase 6.5).
//!
//! Grok Build's structured runtime is its ACP server, launched as
//! `grok [FLAGS] agent stdio`. This module is a thin typed wrapper over
//! [`crate::acp_client::AcpClient`]: it owns the launch argument order verified
//! against `grok --help` and live ACP probes, plus typed session/prompt
//! helpers. The ACP wire protocol itself stays in the shared client.
//!
//! `--no-auto-update` is always first so the detached updater never runs under
//! a supervised session. Model, reasoning effort, and the launch-time approval
//! flag follow the same order Poracode's TypeScript runtime uses; `agent
//! stdio` is always last.

use std::fmt;
use std::io::{Read, Write};
use std::process::Command;

use crate::acp_client::{
    AcpClient, AcpClientCapabilities, AcpClientError, AcpClientHandler, ClientInfo, ContentBlock,
    InitializeResponse, McpServer, PromptResponse, SessionOpenOutcome, SessionUpdate,
};

/// Executable that hosts the Grok ACP server.
pub const GROK_ACP_COMMAND: &str = "grok";

/// The subcommand pair that starts the ACP stdio server.
pub const GROK_ACP_SUBCOMMAND: [&str; 2] = ["agent", "stdio"];

/// Launch configuration for `grok agent stdio`.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct GrokLaunchConfig {
    /// Executable name or absolute path.
    pub binary: String,
    /// Working directory for the agent process.
    pub cwd: Option<String>,
    /// Model id passed as `-m`.
    pub model: Option<String>,
    /// Reasoning effort passed as `--reasoning-effort`.
    pub reasoning_effort: Option<String>,
    /// Whether to pass `--always-approve` (bypass permissions at launch).
    pub always_approve: bool,
    /// Standing instructions passed as `--rules`.
    pub rules: Option<String>,
}

impl Default for GrokLaunchConfig {
    fn default() -> Self {
        Self::new()
    }
}

impl GrokLaunchConfig {
    /// A launch configuration using `grok` from `PATH`.
    pub fn new() -> Self {
        Self {
            binary: GROK_ACP_COMMAND.to_owned(),
            cwd: None,
            model: None,
            reasoning_effort: None,
            always_approve: false,
            rules: None,
        }
    }

    /// Override the executable.
    pub fn with_binary(mut self, binary: impl Into<String>) -> Self {
        self.binary = binary.into();
        self
    }

    /// Set the working directory.
    pub fn with_cwd(mut self, cwd: impl Into<String>) -> Self {
        self.cwd = Some(cwd.into());
        self
    }

    /// Select the model; blank values are ignored so no empty `-m` value is
    /// ever emitted.
    pub fn with_model(mut self, model: impl Into<String>) -> Self {
        let model = model.into();
        let trimmed = model.trim();
        self.model = (!trimmed.is_empty()).then(|| trimmed.to_owned());
        self
    }

    /// Select the reasoning effort; blank values are ignored so no empty
    /// `--reasoning-effort` value is ever emitted.
    pub fn with_reasoning_effort(mut self, effort: impl Into<String>) -> Self {
        let effort = effort.into();
        let trimmed = effort.trim();
        self.reasoning_effort = (!trimmed.is_empty()).then(|| trimmed.to_owned());
        self
    }

    /// Standing instructions added to the agent's rules.
    pub fn with_rules(mut self, rules: impl Into<String>) -> Self {
        self.rules = Some(rules.into());
        self
    }

    /// Enable the launch-time approval bypass.
    pub fn with_always_approve(mut self, always_approve: bool) -> Self {
        self.always_approve = always_approve;
        self
    }

    /// Arguments after the executable name, in launch order.
    pub fn args(&self) -> Vec<String> {
        let mut args = vec!["--no-auto-update".to_owned()];
        if let Some(rules) = &self.rules {
            args.push("--rules".to_owned());
            args.push(rules.clone());
        }
        if let Some(model) = &self.model {
            args.push("-m".to_owned());
            args.push(model.clone());
        }
        if let Some(effort) = &self.reasoning_effort {
            args.push("--reasoning-effort".to_owned());
            args.push(effort.clone());
        }
        if self.always_approve {
            args.push("--always-approve".to_owned());
        }
        args.extend(GROK_ACP_SUBCOMMAND.iter().map(|arg| (*arg).to_owned()));
        args
    }

    /// Build the agent command.
    pub fn command(&self) -> Command {
        let mut command = Command::new(&self.binary);
        command.args(self.args());
        if let Some(cwd) = &self.cwd {
            command.current_dir(cwd);
        }
        command
    }
}

/// Why a Grok ACP call failed.
#[derive(Debug)]
pub enum GrokClientError {
    /// The transport failed or the ACP client rejected a message.
    Acp(AcpClientError),
}

impl fmt::Display for GrokClientError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Acp(error) => write!(formatter, "Grok ACP error: {error}"),
        }
    }
}

impl std::error::Error for GrokClientError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::Acp(error) => Some(error),
        }
    }
}

impl From<AcpClientError> for GrokClientError {
    fn from(error: AcpClientError) -> Self {
        Self::Acp(error)
    }
}

/// Thin typed wrapper over the shared ACP client for Grok.
pub struct GrokClient<R, W> {
    acp: AcpClient<R, W>,
}

impl<R: Read, W: Write> GrokClient<R, W> {
    /// Build a client over the agent's stdout/stdin (or any test pipe).
    pub fn new(reader: R, writer: W) -> Self {
        Self {
            acp: AcpClient::new(reader, writer),
        }
    }

    /// Run the ACP handshake, advertising no client capabilities.
    pub fn initialize(
        &mut self,
        client_name: &str,
        client_version: &str,
    ) -> Result<InitializeResponse, GrokClientError> {
        self.acp
            .initialize(&ClientInfo::new(client_name, client_version))
            .map_err(GrokClientError::from)
    }

    /// Run the ACP handshake, advertising the client capabilities the session
    /// handler serves.
    pub fn initialize_with_capabilities(
        &mut self,
        client_name: &str,
        client_version: &str,
        capabilities: AcpClientCapabilities,
    ) -> Result<InitializeResponse, GrokClientError> {
        self.acp
            .initialize_with_capabilities(
                &ClientInfo::new(client_name, client_version),
                capabilities,
            )
            .map_err(GrokClientError::from)
    }

    /// Open a new agent session and return its id.
    pub fn start_session(
        &mut self,
        cwd: &str,
        mcp_servers: &[McpServer],
    ) -> Result<String, GrokClientError> {
        self.acp
            .session_new(cwd, mcp_servers)
            .map_err(GrokClientError::from)
    }

    /// Load an existing ACP session (`session/load`).
    pub fn load_session(
        &mut self,
        session_id: &str,
        cwd: &str,
        mcp_servers: &[McpServer],
        on_update: &mut dyn FnMut(&SessionUpdate),
    ) -> Result<SessionOpenOutcome, GrokClientError> {
        self.acp
            .session_load(session_id, cwd, mcp_servers, on_update)
            .map_err(GrokClientError::from)
    }

    /// Load an existing ACP session (`session/load`) while serving agent requests.
    pub fn load_session_with_handler(
        &mut self,
        session_id: &str,
        cwd: &str,
        mcp_servers: &[McpServer],
        on_update: &mut dyn FnMut(&SessionUpdate),
        handler: &mut dyn AcpClientHandler,
    ) -> Result<SessionOpenOutcome, GrokClientError> {
        self.acp
            .session_load_with_handler(session_id, cwd, mcp_servers, on_update, handler)
            .map_err(GrokClientError::from)
    }

    /// Resume an existing ACP session (`session/resume`).
    pub fn resume_session(
        &mut self,
        session_id: &str,
        cwd: &str,
        mcp_servers: &[McpServer],
        on_update: &mut dyn FnMut(&SessionUpdate),
    ) -> Result<SessionOpenOutcome, GrokClientError> {
        self.acp
            .session_resume(session_id, cwd, mcp_servers, on_update)
            .map_err(GrokClientError::from)
    }

    /// Resume an existing ACP session (`session/resume`) while serving agent requests.
    pub fn resume_session_with_handler(
        &mut self,
        session_id: &str,
        cwd: &str,
        mcp_servers: &[McpServer],
        on_update: &mut dyn FnMut(&SessionUpdate),
        handler: &mut dyn AcpClientHandler,
    ) -> Result<SessionOpenOutcome, GrokClientError> {
        self.acp
            .session_resume_with_handler(session_id, cwd, mcp_servers, on_update, handler)
            .map_err(GrokClientError::from)
    }

    /// Close an open ACP session (`session/close`).
    pub fn close_session(&mut self, session_id: &str) -> Result<(), GrokClientError> {
        self.acp
            .session_close(session_id)
            .map_err(GrokClientError::from)
    }

    /// Send one text prompt, dispatching `session/update` notifications until
    /// the turn response arrives.
    pub fn send_prompt(
        &mut self,
        session_id: &str,
        prompt: &str,
        on_update: &mut dyn FnMut(&SessionUpdate),
    ) -> Result<PromptResponse, GrokClientError> {
        self.acp
            .session_prompt(session_id, &[ContentBlock::text(prompt)], on_update)
            .map_err(GrokClientError::from)
    }

    /// Send one text prompt while serving agent-initiated client requests.
    pub fn send_prompt_with_handler(
        &mut self,
        session_id: &str,
        prompt: &str,
        on_update: &mut dyn FnMut(&SessionUpdate),
        handler: &mut dyn AcpClientHandler,
    ) -> Result<PromptResponse, GrokClientError> {
        self.acp
            .session_prompt_with_handler(
                session_id,
                &[ContentBlock::text(prompt)],
                on_update,
                handler,
            )
            .map_err(GrokClientError::from)
    }

    /// Cancel the in-flight turn for a session.
    pub fn cancel(&mut self, session_id: &str) -> Result<(), GrokClientError> {
        self.acp
            .session_cancel(session_id)
            .map_err(GrokClientError::from)
    }

    /// The underlying ACP client, for diagnostics and advanced calls.
    pub fn acp(&self) -> &AcpClient<R, W> {
        &self.acp
    }

    /// The mutable underlying ACP client.
    pub fn acp_mut(&mut self) -> &mut AcpClient<R, W> {
        &mut self.acp
    }
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;
    use crate::acp_client::SessionUpdateKind;
    use serde_json::{Value, json};
    use std::io::Cursor;

    fn scripted(lines: &[Value]) -> GrokClient<Cursor<Vec<u8>>, Vec<u8>> {
        let mut input = Vec::new();
        for line in lines {
            input.extend_from_slice(line.to_string().as_bytes());
            input.push(b'\n');
        }
        GrokClient::new(Cursor::new(input), Vec::new())
    }

    fn written_messages(writer: &[u8]) -> Vec<Value> {
        writer
            .split(|byte| *byte == b'\n')
            .filter(|line| !line.is_empty())
            .map(|line| serde_json::from_slice(line).expect("written JSON"))
            .collect()
    }

    fn response(id: u64, result: Value) -> Value {
        json!({ "jsonrpc": "2.0", "id": id, "result": result })
    }

    #[test]
    fn launch_args_keep_the_verified_order_and_end_with_agent_stdio() {
        assert_eq!(
            GrokLaunchConfig::new().args(),
            ["--no-auto-update", "agent", "stdio"]
        );
        assert_eq!(
            GrokLaunchConfig::new()
                .with_model("grok-4.5")
                .with_reasoning_effort("high")
                .with_always_approve(true)
                .args(),
            [
                "--no-auto-update",
                "-m",
                "grok-4.5",
                "--reasoning-effort",
                "high",
                "--always-approve",
                "agent",
                "stdio"
            ]
        );
    }

    #[test]
    fn blank_model_and_reasoning_effort_never_emit_empty_flag_values() {
        assert_eq!(
            GrokLaunchConfig::new()
                .with_model("   ")
                .with_reasoning_effort("")
                .args(),
            ["--no-auto-update", "agent", "stdio"]
        );
        // Non-blank values are trimmed before launching.
        assert_eq!(
            GrokLaunchConfig::new()
                .with_model(" grok-4.5 ")
                .with_reasoning_effort(" high ")
                .args(),
            [
                "--no-auto-update",
                "-m",
                "grok-4.5",
                "--reasoning-effort",
                "high",
                "agent",
                "stdio"
            ]
        );
    }

    #[test]
    fn launch_command_carries_the_binary_and_working_directory() {
        let command = GrokLaunchConfig::new()
            .with_binary("/opt/grok")
            .with_cwd("/work/project")
            .with_model("grok-4.5")
            .command();
        assert_eq!(command.get_program(), "/opt/grok");
        assert_eq!(
            command.get_args().collect::<Vec<_>>(),
            ["--no-auto-update", "-m", "grok-4.5", "agent", "stdio"]
        );
        assert_eq!(
            command.get_current_dir(),
            Some(std::path::Path::new("/work/project"))
        );
    }

    #[test]
    fn initialize_start_session_prompt_and_cancel_use_the_shared_acp_wire_shape() {
        let mut client = scripted(&[
            response(
                1,
                json!({
                    "protocolVersion": 1,
                    "agentInfo": { "name": "grok", "version": "0.2.118" },
                    "agentCapabilities": {
                        "loadSession": true,
                        "promptCapabilities": { "image": true, "audio": false, "embeddedContext": true }
                    }
                }),
            ),
            response(2, json!({ "sessionId": "grok-session" })),
            json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "sessionId": "grok-session",
                    "update": {
                        "sessionUpdate": "agent_thought_chunk",
                        "content": { "type": "text", "text": "Working" }
                    }
                }
            }),
            response(3, json!({ "stopReason": "end_turn" })),
        ]);

        let initialize = client.initialize("poracode", "0.1.0").expect("initialize");
        assert_eq!(
            initialize
                .agent_info
                .as_ref()
                .map(|info| info.name.as_str()),
            Some("grok")
        );
        assert!(initialize.agent_capabilities.load_session);

        let session_id = client
            .start_session("/work/project", &[])
            .expect("session/new");
        assert_eq!(session_id, "grok-session");

        let mut updates = Vec::new();
        let prompt = client
            .send_prompt(&session_id, "Summarize", &mut |update| {
                updates.push(update.clone())
            })
            .expect("session/prompt");
        assert_eq!(prompt.stop_reason, "end_turn");
        assert_eq!(updates.len(), 1);
        assert_eq!(
            updates[0].kind,
            SessionUpdateKind::AgentThoughtChunk(ContentBlock::Text {
                text: "Working".to_owned()
            })
        );

        client.cancel(&session_id).expect("session/cancel");

        let messages = written_messages(client.acp().writer());
        assert_eq!(messages[0]["method"], "initialize");
        assert_eq!(messages[1]["method"], "session/new");
        assert_eq!(messages[2]["method"], "session/prompt");
        assert_eq!(messages[2]["params"]["prompt"][0]["text"], "Summarize");
        assert_eq!(messages[3]["method"], "session/cancel");
    }

    #[test]
    fn load_resume_and_close_session_delegate_to_acp() {
        let mut client = scripted(&[
            response(1, json!({ "modes": { "currentModeId": "default" } })),
            response(2, json!({ "sessionId": "grok-1" })),
            response(3, json!({})),
        ]);
        let loaded = client
            .load_session("grok-1", "/work/project", &[], &mut |_| {})
            .expect("load_session");
        assert_eq!(loaded.session_id, "grok-1");
        let resumed = client
            .resume_session("grok-1", "/work/project", &[], &mut |_| {})
            .expect("resume_session");
        assert_eq!(resumed.session_id, "grok-1");
        client.close_session("grok-1").expect("close_session");
        let messages = written_messages(client.acp().writer());
        assert_eq!(messages[0]["method"], "session/load");
        assert_eq!(messages[1]["method"], "session/resume");
        assert_eq!(messages[2]["method"], "session/close");
    }
}
