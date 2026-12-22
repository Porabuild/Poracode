//! Outcome shared by the host commands behind the remote API and MCP tools.

use serde_json::Value;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CommandError {
    pub status: u16,
    pub code: String,
    pub message: String,
}

impl CommandError {
    pub fn new(status: u16, code: &str, message: impl Into<String>) -> Self {
        Self {
            status,
            code: code.to_owned(),
            message: message.into(),
        }
    }

    pub(crate) fn database(message: impl Into<String>) -> Self {
        Self::new(500, "database_error", message)
    }
}

pub type Outcome<T> = Result<T, CommandError>;

/// Runs a supervisor procedure. `None` means this host has no supervisor.
pub type SupervisorCall<'a> = dyn Fn(&str, Value) -> Option<Outcome<Value>> + 'a;
