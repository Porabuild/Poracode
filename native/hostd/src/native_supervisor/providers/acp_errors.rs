//! What a failed ACP request tells the user.

use std::sync::LazyLock;

use regex::Regex;

use super::*;

/// Whether an agent's own error says its sign-in was rejected. None leaves it
/// to the standard `auth_required` error, which some agents also answer with
/// when signing in again would not help.
pub(super) type SignInCheck = fn(message: &str, data: Option<&Value>) -> Option<bool>;

const AUTH_REQUIRED: i64 = -32000;
const AUTH_REQUIRED_MESSAGE: &str = "Authentication required";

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

static API_BODY: LazyLock<Option<Regex>> =
    LazyLock::new(|| Regex::new(r"(?i)^Error:\s*(\d{3})\s*(\{[\s\S]*\})$").ok());
static API_NO_BODY: LazyLock<Option<Regex>> =
    LazyLock::new(|| Regex::new(r"(?i)^Error:\s*(\d{3})\s+status code\s*\(no body\)$").ok());
static API_LINE: LazyLock<Option<Regex>> =
    LazyLock::new(|| Regex::new(r"(?i)^Error:\s*(\d{3})\s+(.+)$").ok());
static FATAL_QUOTA: LazyLock<Option<Regex>> = LazyLock::new(|| {
    Regex::new(r"(?i)quota reached|rate limit exceeded \(http 429\)|http 429").ok()
});

fn status_message(code: &str) -> String {
    match code {
        "401" => "Authentication failed (HTTP 401). Sign in again or refresh your credentials."
            .to_owned(),
        "402" => "Payment or usage limit reached (HTTP 402). Check your account billing or usage."
            .to_owned(),
        "403" => "Access denied (HTTP 403). Your account may lack permission for this model or \
                  workspace."
            .to_owned(),
        "429" => "Rate limit exceeded (HTTP 429). Wait and retry, or switch models.".to_owned(),
        _ => format!("Request failed (HTTP {code})."),
    }
}

/// Agent text is shown as an error, so it gets the same care as error details.
pub(super) fn reply_detail(text: &str) -> String {
    text.trim()
        .lines()
        .map(crate::host_admin::redact_diagnostic_line)
        .collect::<Vec<_>>()
        .join("\n")
        .chars()
        .take(MAX_DETAIL_CHARS)
        .collect()
}

/// An API failure an agent writes into its reply as the whole of one chunk,
/// instead of failing the request: `Error: 402 {..}`, `Error: 403 status code
/// (no body)` or `Error: 500 <reason>`.
pub(super) fn api_error_reply(text: &str) -> Option<String> {
    let text = text.trim();
    let captures = |pattern: &'static LazyLock<Option<Regex>>| pattern.as_ref()?.captures(text);
    if let Some(found) = captures(&API_BODY) {
        let body: Value = serde_json::from_str(&found[2]).ok()?;
        let field = |key: &str| {
            body[key]
                .as_str()
                .map(str::trim)
                .filter(|text| !text.is_empty())
        };
        let shown = body["displayToUser"] == true;
        return field("detail")
            .or_else(|| field("title").filter(|_| shown))
            .map(reply_detail)
            .or_else(|| shown.then(|| status_message(&found[1])));
    }
    if let Some(found) = captures(&API_NO_BODY) {
        return Some(status_message(&found[1]));
    }
    let found = captures(&API_LINE)?;
    let detail = found[2].trim();
    if detail.starts_with('{') {
        return None;
    }
    Some(if detail.to_lowercase().starts_with("status code") {
        status_message(&found[1])
    } else {
        reply_detail(detail)
    })
}

/// A quota failure that waiting on the open prompt cannot recover from: such an
/// agent may retry it forever.
pub(super) fn is_fatal_quota(message: &str) -> bool {
    FATAL_QUOTA.as_ref().is_some_and(|r| r.is_match(message))
}

/// Lets the host end a prompt the agent would go on retrying, over whatever
/// watch the provider has for its replies.
pub(super) struct GiveUp {
    pub(super) watch: Option<Box<dyn acp_profiles::ReplyWatch>>,
    pub(super) given_up: Arc<AtomicBool>,
}

impl acp_profiles::ReplyWatch for GiveUp {
    fn start(&mut self) {
        self.given_up.store(false, Ordering::Release);
        if let Some(watch) = &mut self.watch {
            watch.start();
        }
    }

    fn observe(&mut self, update: &SessionUpdate) {
        if let Some(watch) = &mut self.watch {
            watch.observe(update);
        }
    }

    fn ended(&mut self) -> bool {
        self.given_up.load(Ordering::Acquire)
            || self.watch.as_mut().is_some_and(|watch| watch.ended())
    }
}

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
    let known = check.and_then(|rejected| rejected(message, data));
    let auth_required =
        known.unwrap_or(*code == AUTH_REQUIRED && message.starts_with(AUTH_REQUIRED_MESSAGE));
    let message = agent_message(message, data).unwrap_or_else(|| error.to_string());
    // The reason behind it is the whole message once signing in is not it.
    let message = match message.strip_prefix(AUTH_REQUIRED_MESSAGE) {
        Some(reason) if known == Some(false) => reason.trim_start_matches([':', ' ']).to_owned(),
        _ => message,
    };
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
