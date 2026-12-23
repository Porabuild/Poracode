//! What a failed ACP request tells the user.

use std::sync::LazyLock;

use regex::Regex;

use super::*;

/// Whether an agent's own error says its sign-in was rejected, for agents
/// that do not answer with the standard `auth_required` error.
pub(super) type SignInCheck = fn(message: &str, data: Option<&Value>) -> bool;

const AUTH_REQUIRED: i64 = -32000;

static MCP_REJECTED: LazyLock<Option<Regex>> =
    LazyLock::new(|| Regex::new(r"(?i)\bMCP\b[^\n]*\b(Unauthorized|401)\b").ok());
static MCP_SERVER: LazyLock<Option<Regex>> =
    LazyLock::new(|| Regex::new(r"(?i)\bMCP load failed for ([^:]+):").ok());
static NOT_FOUND: LazyLock<Option<Regex>> = LazyLock::new(|| Regex::new(r"(?i)not\s+found").ok());

pub(super) struct Failure {
    pub(super) message: String,
    pub(super) auth_required: bool,
}

const MAX_DETAIL_CHARS: usize = 2048;

/// Agents put raw diagnostics here, which can quote a request's headers.
fn detail(data: Option<&Value>) -> Option<String> {
    ["details", "detail"]
        .iter()
        .find_map(|key| {
            data?[*key]
                .as_str()
                .map(str::trim)
                .filter(|text| !text.is_empty())
        })
        .map(|text| {
            crate::host_admin::redact_diagnostic_line(text)
                .chars()
                .take(MAX_DETAIL_CHARS)
                .collect()
        })
}

/// The agent's own words, preferring the details behind a bare "Internal
/// error".
fn agent_message(message: &str, data: Option<&Value>) -> Option<String> {
    let message = message.trim();
    let lower = message.to_lowercase();
    let generic = lower == "internal error" || lower.starts_with("internal error:");
    match detail(data) {
        Some(detail) if generic || message.is_empty() => Some(detail),
        _ => (!message.is_empty()).then(|| message.to_owned()),
    }
}

/// Sessions keep the MCP credentials they opened with, so a rejected one is
/// only fixed by signing in again and starting over.
fn with_mcp_sign_in_hint(message: String) -> String {
    if !MCP_REJECTED.as_ref().is_some_and(|r| r.is_match(&message)) {
        return message;
    }
    let server = MCP_SERVER
        .as_ref()
        .and_then(|r| r.captures(&message))
        .and_then(|found| found.get(1))
        .map(|name| format!("MCP server \"{}\"", name.as_str().trim()))
        .unwrap_or_else(|| "An MCP server".to_owned());
    format!(
        "{message}\n{server} rejected its saved sign-in (HTTP 401). Re-authenticate it in MCP \
         settings and start a new thread — this thread keeps the credentials from when its \
         session opened."
    )
}

pub(super) fn failure(error: &AcpClientError, check: Option<SignInCheck>) -> Failure {
    let AcpClientError::Rpc {
        code,
        message,
        data,
    } = error
    else {
        return Failure {
            message: with_mcp_sign_in_hint(error.to_string()),
            auth_required: false,
        };
    };
    let data = data.as_ref();
    let auth_required = (*code == AUTH_REQUIRED && message.starts_with("Authentication required"))
        || check.is_some_and(|rejected| rejected(message, data));
    let message = agent_message(message, data).unwrap_or_else(|| error.to_string());
    Failure {
        message: with_mcp_sign_in_hint(message),
        auth_required,
    }
}

/// Whether a rejected prompt only says it was aborted, which some agents
/// answer a cancel with.
pub(super) fn is_abort(error: &AcpClientError) -> bool {
    let message = failure(error, None).message.trim().to_lowercase();
    let message = message.strip_suffix('.').unwrap_or(&message);
    let message = message
        .strip_prefix("the ")
        .unwrap_or(message)
        .trim_start_matches("request was ")
        .trim_start_matches("operation was ");
    matches!(message, "abort" | "aborted")
}

/// The message for a conversation the agent would not load or resume.
pub(super) fn resume_failure(error: &AcpClientError) -> String {
    let (message, reported) = match error {
        AcpClientError::Rpc { message, data, .. } => (
            message.clone(),
            data.as_ref().and_then(|data| data["message"].as_str()),
        ),
        _ => (error.to_string(), None),
    };
    let lost = NOT_FOUND.as_ref().is_some_and(|not_found| match reported {
        Some(reported) => not_found.is_match(reported),
        None => {
            let lower = message.to_lowercase();
            lower
                .find("session")
                .is_some_and(|at| not_found.is_match(&lower[at..]))
        }
    });
    if lost {
        return "This conversation can't be resumed — the agent no longer recognizes this \
                session. Start a new thread to continue."
            .to_owned();
    }
    format!(
        "This conversation can't be resumed: {}. Start a new thread to continue.",
        reported.unwrap_or(&message)
    )
}
