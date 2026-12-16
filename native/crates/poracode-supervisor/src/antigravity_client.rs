//! Antigravity built-in `agy acp` client (performance-plan Phase 6.5).
//!
//! Antigravity's structured runtime ships inside the `agy` CLI as the
//! `agy acp` ACP server. This module is a thin typed wrapper over
//! [`crate::acp_client::AcpClient`]: it owns the launch arguments (including
//! the dedicated Chat data root), the minimum CLI version gate, and typed
//! session/prompt helpers. The ACP wire protocol itself stays in the shared
//! client.
//!
//! Chat requires `agy` 1.5.4 or newer: 1.5.0 introduced the built-in server,
//! but close/reload/resume, permissions, and mode persistence become reliable
//! at 1.5.4. [`validate_agy_version`] parses a strict three-part semantic
//! version and rejects anything older.

use std::fmt;
use std::io::{Read, Write};
use std::process::Command;

use crate::acp_client::{
    AcpClient, AcpClientCapabilities, AcpClientError, AcpClientHandler, ClientInfo, ContentBlock,
    InitializeResponse, McpServer, PromptResponse, SessionOpenOutcome, SessionUpdate,
};

/// ACP registry-style id of Antigravity's built-in Chat runtime.
pub const ANTIGRAVITY_ACP_DATA_ROOT_NAME: &str = "antigravity-acp";

/// Executable that hosts the built-in ACP server.
pub const ANTIGRAVITY_ACP_COMMAND: &str = "agy";

/// Fixed arguments for `agy acp` launches.
pub const ANTIGRAVITY_ACP_ARGS: [&str; 3] =
    ["acp", "--app-data-dir", ANTIGRAVITY_ACP_DATA_ROOT_NAME];

/// Environment variable that keeps `agy`'s detached self-updater out of a
/// supervised Chat session.
pub const ANTIGRAVITY_DISABLE_AUTO_UPDATE_ENV: (&str, &str) =
    ("AGY_CLI_DISABLE_AUTO_UPDATE", "true");

/// Oldest `agy` with a reliable built-in ACP server.
pub const ANTIGRAVITY_MIN_AGY_VERSION: AgyVersion = AgyVersion {
    major: 1,
    minor: 5,
    patch: 4,
};

/// A parsed `agy` semantic version.
#[derive(Clone, Copy, Debug, Eq, Ord, PartialEq, PartialOrd)]
pub struct AgyVersion {
    /// Major component.
    pub major: u64,
    /// Minor component.
    pub minor: u64,
    /// Patch component.
    pub patch: u64,
}

impl AgyVersion {
    /// Parse a strict `MAJOR.MINOR.PATCH` version.
    ///
    /// Exactly three dot-separated numeric components are accepted: no `v`
    /// prefix, pre-release or build suffix, leading zero, or missing part.
    pub fn parse(version: &str) -> Result<Self, AgyVersionError> {
        let invalid = || AgyVersionError::Invalid {
            version: version.to_owned(),
        };
        let mut parts = version.split('.');
        let major = parse_component(parts.next().ok_or_else(invalid)?).ok_or_else(invalid)?;
        let minor = parse_component(parts.next().ok_or_else(invalid)?).ok_or_else(invalid)?;
        let patch = parse_component(parts.next().ok_or_else(invalid)?).ok_or_else(invalid)?;
        if parts.next().is_some() {
            return Err(invalid());
        }
        Ok(Self {
            major,
            minor,
            patch,
        })
    }
}

impl fmt::Display for AgyVersion {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(formatter, "{}.{}.{}", self.major, self.minor, self.patch)
    }
}

/// Why an `agy` version string was rejected.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum AgyVersionError {
    /// The string is not a strict three-part semantic version.
    Invalid {
        /// Offending version string.
        version: String,
    },
    /// The version is valid but older than [`ANTIGRAVITY_MIN_AGY_VERSION`].
    TooOld {
        /// Parsed version.
        found: AgyVersion,
        /// Minimum accepted version.
        minimum: AgyVersion,
    },
}

impl fmt::Display for AgyVersionError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Invalid { version } => {
                write!(formatter, "invalid agy version {version:?}")
            }
            Self::TooOld { found, minimum } => write!(
                formatter,
                "agy {found} is older than the required minimum {minimum}"
            ),
        }
    }
}

impl std::error::Error for AgyVersionError {}

/// Validate the `agy` CLI version required by the built-in ACP server.
///
/// Returns `Ok(())` only for a strict three-part version at or above
/// [`ANTIGRAVITY_MIN_AGY_VERSION`].
pub fn validate_agy_version(version: &str) -> Result<(), AgyVersionError> {
    let parsed = AgyVersion::parse(version)?;
    if parsed < ANTIGRAVITY_MIN_AGY_VERSION {
        return Err(AgyVersionError::TooOld {
            found: parsed,
            minimum: ANTIGRAVITY_MIN_AGY_VERSION,
        });
    }
    Ok(())
}

/// Launch configuration for the built-in `agy acp` server.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AntigravityLaunchConfig {
    /// Executable name or absolute path.
    pub binary: String,
    /// Working directory for the agent process.
    pub cwd: Option<String>,
}

impl Default for AntigravityLaunchConfig {
    fn default() -> Self {
        Self::new()
    }
}

impl AntigravityLaunchConfig {
    /// A launch configuration using `agy` from `PATH`.
    pub fn new() -> Self {
        Self {
            binary: ANTIGRAVITY_ACP_COMMAND.to_owned(),
            cwd: None,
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

    /// Arguments after the executable name.
    pub fn args(&self) -> Vec<String> {
        ANTIGRAVITY_ACP_ARGS
            .iter()
            .map(|argument| (*argument).to_owned())
            .collect()
    }

    /// Build the agent command, including the self-updater opt-out.
    pub fn command(&self) -> Command {
        let mut command = Command::new(&self.binary);
        command.args(ANTIGRAVITY_ACP_ARGS);
        command.env(
            ANTIGRAVITY_DISABLE_AUTO_UPDATE_ENV.0,
            ANTIGRAVITY_DISABLE_AUTO_UPDATE_ENV.1,
        );
        if let Some(cwd) = &self.cwd {
            command.current_dir(cwd);
        }
        command
    }
}

fn parse_component(component: &str) -> Option<u64> {
    if component.is_empty()
        || !component.bytes().all(|byte| byte.is_ascii_digit())
        || (component.len() > 1 && component.starts_with('0'))
    {
        return None;
    }
    component.parse().ok()
}

/// Why an Antigravity ACP call failed.
#[derive(Debug)]
pub enum AntigravityClientError {
    /// The transport failed or the ACP client rejected a message.
    Acp(AcpClientError),
    /// The supplied `agy` version cannot host the built-in ACP server.
    Version(AgyVersionError),
}

impl fmt::Display for AntigravityClientError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Acp(error) => write!(formatter, "Antigravity ACP error: {error}"),
            Self::Version(error) => write!(formatter, "Antigravity version error: {error}"),
        }
    }
}

impl std::error::Error for AntigravityClientError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::Acp(error) => Some(error),
            Self::Version(error) => Some(error),
        }
    }
}

impl From<AcpClientError> for AntigravityClientError {
    fn from(error: AcpClientError) -> Self {
        Self::Acp(error)
    }
}

impl From<AgyVersionError> for AntigravityClientError {
    fn from(error: AgyVersionError) -> Self {
        Self::Version(error)
    }
}

/// Thin typed wrapper over the shared ACP client for `agy acp`.
pub struct AntigravityClient<R, W> {
    acp: AcpClient<R, W>,
}

impl<R: Read, W: Write> AntigravityClient<R, W> {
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
    ) -> Result<InitializeResponse, AntigravityClientError> {
        self.acp
            .initialize(&ClientInfo::new(client_name, client_version))
            .map_err(AntigravityClientError::from)
    }

    /// Run the ACP handshake, advertising the client capabilities the session
    /// handler serves.
    pub fn initialize_with_capabilities(
        &mut self,
        client_name: &str,
        client_version: &str,
        capabilities: AcpClientCapabilities,
    ) -> Result<InitializeResponse, AntigravityClientError> {
        self.acp
            .initialize_with_capabilities(
                &ClientInfo::new(client_name, client_version),
                capabilities,
            )
            .map_err(AntigravityClientError::from)
    }

    /// Open a new agent session and return its id.
    pub fn start_session(
        &mut self,
        cwd: &str,
        mcp_servers: &[McpServer],
    ) -> Result<String, AntigravityClientError> {
        self.acp
            .session_new(cwd, mcp_servers)
            .map_err(AntigravityClientError::from)
    }

    /// Load an existing ACP session (`session/load`).
    pub fn load_session(
        &mut self,
        session_id: &str,
        cwd: &str,
        mcp_servers: &[McpServer],
        on_update: &mut dyn FnMut(&SessionUpdate),
    ) -> Result<SessionOpenOutcome, AntigravityClientError> {
        self.acp
            .session_load(session_id, cwd, mcp_servers, on_update)
            .map_err(AntigravityClientError::from)
    }

    /// Load an existing ACP session (`session/load`) while serving agent requests.
    pub fn load_session_with_handler(
        &mut self,
        session_id: &str,
        cwd: &str,
        mcp_servers: &[McpServer],
        on_update: &mut dyn FnMut(&SessionUpdate),
        handler: &mut dyn AcpClientHandler,
    ) -> Result<SessionOpenOutcome, AntigravityClientError> {
        self.acp
            .session_load_with_handler(session_id, cwd, mcp_servers, on_update, handler)
            .map_err(AntigravityClientError::from)
    }

    /// Resume an existing ACP session (`session/resume`).
    pub fn resume_session(
        &mut self,
        session_id: &str,
        cwd: &str,
        mcp_servers: &[McpServer],
        on_update: &mut dyn FnMut(&SessionUpdate),
    ) -> Result<SessionOpenOutcome, AntigravityClientError> {
        self.acp
            .session_resume(session_id, cwd, mcp_servers, on_update)
            .map_err(AntigravityClientError::from)
    }

    /// Resume an existing ACP session (`session/resume`) while serving agent requests.
    pub fn resume_session_with_handler(
        &mut self,
        session_id: &str,
        cwd: &str,
        mcp_servers: &[McpServer],
        on_update: &mut dyn FnMut(&SessionUpdate),
        handler: &mut dyn AcpClientHandler,
    ) -> Result<SessionOpenOutcome, AntigravityClientError> {
        self.acp
            .session_resume_with_handler(session_id, cwd, mcp_servers, on_update, handler)
            .map_err(AntigravityClientError::from)
    }

    /// Close an open ACP session (`session/close`).
    pub fn close_session(&mut self, session_id: &str) -> Result<(), AntigravityClientError> {
        self.acp
            .session_close(session_id)
            .map_err(AntigravityClientError::from)
    }

    /// Send one text prompt, dispatching `session/update` notifications until
    /// the turn response arrives.
    pub fn send_prompt(
        &mut self,
        session_id: &str,
        prompt: &str,
        on_update: &mut dyn FnMut(&SessionUpdate),
    ) -> Result<PromptResponse, AntigravityClientError> {
        self.acp
            .session_prompt(session_id, &[ContentBlock::text(prompt)], on_update)
            .map_err(AntigravityClientError::from)
    }

    /// Send one text prompt while serving agent-initiated client requests.
    pub fn send_prompt_with_handler(
        &mut self,
        session_id: &str,
        prompt: &str,
        on_update: &mut dyn FnMut(&SessionUpdate),
        handler: &mut dyn AcpClientHandler,
    ) -> Result<PromptResponse, AntigravityClientError> {
        self.acp
            .session_prompt_with_handler(
                session_id,
                &[ContentBlock::text(prompt)],
                on_update,
                handler,
            )
            .map_err(AntigravityClientError::from)
    }

    /// Cancel the in-flight turn for a session.
    pub fn cancel(&mut self, session_id: &str) -> Result<(), AntigravityClientError> {
        self.acp
            .session_cancel(session_id)
            .map_err(AntigravityClientError::from)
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
    use serde_json::{Value, json};
    use std::io::Cursor;

    fn scripted(lines: &[Value]) -> AntigravityClient<Cursor<Vec<u8>>, Vec<u8>> {
        let mut input = Vec::new();
        for line in lines {
            input.extend_from_slice(line.to_string().as_bytes());
            input.push(b'\n');
        }
        AntigravityClient::new(Cursor::new(input), Vec::new())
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
    fn validate_agy_version_accepts_the_minimum_and_newer_releases() {
        for version in ["1.5.4", "1.5.14", "1.6.0", "2.0.0"] {
            validate_agy_version(version).expect("supported version");
            assert_eq!(
                AgyVersion::parse(version)
                    .expect("parsed version")
                    .to_string(),
                version
            );
        }
    }

    #[test]
    fn validate_agy_version_rejects_older_and_malformed_strings() {
        for version in ["1.5.3", "0.9.9", "1.4.99"] {
            assert!(matches!(
                validate_agy_version(version),
                Err(AgyVersionError::TooOld { .. })
            ));
        }
        for version in [
            "",
            "1.5",
            "1.5.4.1",
            "v1.5.4",
            "1.5.4-beta",
            "1.05.4",
            "1.x.4",
        ] {
            assert!(
                matches!(
                    validate_agy_version(version),
                    Err(AgyVersionError::Invalid { .. })
                ),
                "expected {version:?} to be invalid"
            );
        }
    }

    #[test]
    fn launch_config_uses_the_chat_data_root_and_disables_auto_update() {
        let config = AntigravityLaunchConfig::new()
            .with_binary("/opt/agy")
            .with_cwd("/work/project");
        assert_eq!(config.args(), ["acp", "--app-data-dir", "antigravity-acp"]);

        let command = config.command();
        assert_eq!(command.get_program(), "/opt/agy");
        assert_eq!(
            command.get_args().collect::<Vec<_>>(),
            ["acp", "--app-data-dir", "antigravity-acp"]
        );
        assert_eq!(
            command.get_current_dir(),
            Some(std::path::Path::new("/work/project"))
        );
        let auto_update = command
            .get_envs()
            .find(|(name, _)| *name == "AGY_CLI_DISABLE_AUTO_UPDATE")
            .and_then(|(_, value)| value);
        assert_eq!(auto_update, Some(std::ffi::OsStr::new("true")));
    }

    #[test]
    fn initialize_start_session_and_prompt_use_the_shared_acp_wire_shape() {
        let mut client = scripted(&[
            response(
                1,
                json!({
                    "protocolVersion": 1,
                    "agentInfo": { "name": "Antigravity ACP Server", "version": "1.5.4" }
                }),
            ),
            response(2, json!({ "sessionId": "antigravity-session" })),
            json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "sessionId": "antigravity-session",
                    "update": {
                        "sessionUpdate": "agent_message_chunk",
                        "content": { "type": "text", "text": "Hello" }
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
            Some("Antigravity ACP Server")
        );

        let session_id = client
            .start_session("/work/project", &[])
            .expect("session/new");
        assert_eq!(session_id, "antigravity-session");

        let mut updates = Vec::new();
        let prompt = client
            .send_prompt(&session_id, "Hello", &mut |update| {
                updates.push(update.clone())
            })
            .expect("session/prompt");
        assert_eq!(prompt.stop_reason, "end_turn");
        assert_eq!(updates.len(), 1);
        assert_eq!(updates[0].session_id, "antigravity-session");

        client.cancel(&session_id).expect("session/cancel");

        let messages = written_messages(client.acp().writer());
        assert_eq!(messages[0]["method"], "initialize");
        assert_eq!(messages[0]["params"]["clientInfo"]["name"], "poracode");
        assert_eq!(messages[1]["method"], "session/new");
        assert_eq!(messages[1]["params"]["cwd"], "/work/project");
        assert_eq!(messages[2]["method"], "session/prompt");
        assert_eq!(messages[2]["params"]["prompt"][0]["text"], "Hello");
        assert_eq!(messages[3]["method"], "session/cancel");
        assert_eq!(messages[3]["params"]["sessionId"], "antigravity-session");
    }

    #[test]
    fn load_resume_and_close_session_delegate_to_acp() {
        let mut client = scripted(&[
            response(1, json!({ "modes": { "currentModeId": "default" } })),
            response(2, json!({ "sessionId": "agy-1" })),
            response(3, json!({})),
        ]);
        let loaded = client
            .load_session("agy-1", "/work/project", &[], &mut |_| {})
            .expect("load_session");
        assert_eq!(loaded.session_id, "agy-1");
        let resumed = client
            .resume_session("agy-1", "/work/project", &[], &mut |_| {})
            .expect("resume_session");
        assert_eq!(resumed.session_id, "agy-1");
        client.close_session("agy-1").expect("close_session");
        let messages = written_messages(client.acp().writer());
        assert_eq!(messages[0]["method"], "session/load");
        assert_eq!(messages[1]["method"], "session/resume");
        assert_eq!(messages[2]["method"], "session/close");
    }
}
