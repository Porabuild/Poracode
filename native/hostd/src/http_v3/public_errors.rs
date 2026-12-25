//! What a remote client may read of a host failure.
//!
//! Text from the supervisor, the database or the file system can name host
//! paths, tool output or credentials. Those failures answer with a fixed
//! sentence and the detail stays in the host log. Messages the host words for
//! clients (refusals, validation, conflicts) pass through, as does what a tool
//! such as git or adb said, without any credential in it.

use std::sync::LazyLock;

use regex::Regex;
use serde_json::Value;

use super::V3Response;
use crate::native_supervisor::git_admission::{
    DEFAULT_ADMISSION_WAIT_TIMEOUT_MS, DEFAULT_CHECKOUT_WAIT_TIMEOUT_MS,
};
use crate::native_supervisor::git_workspace::GIT_MISSING;

/// The fixed sentence for a code whose message carries internal detail.
fn public_message(status: u16, code: &str) -> Option<&'static str> {
    // Refused writes answer with the database's own code and wording.
    if code.starts_with("SQLITE_") {
        return Some("The host database operation failed.");
    }
    Some(match code {
        "supervisor_bridge_error" | "supervisor_error" => "The supervisor request failed.",
        "supervisor_unavailable" => "The supervisor is not available.",
        "supervisor_bridge_not_configured" => "The supervisor bridge is not configured.",
        "database_error" => "The host database operation failed.",
        "internal_error" => "Internal server error.",
        "git_admission_queue_full" | "git_admission_wait_timeout" | "git_admission_cancelled" => {
            "Git work is temporarily unavailable. Retry the operation."
        }
        "host_update_failed" => "The host update failed.",
        "worktree_setup_failed" => "The worktree setup could not be started.",
        "session_import_failed" => "The session could not be imported.",
        "browser_command_failed" => "The browser command failed.",
        "transfer_failed" => "The thread transfer failed.",
        // A 422 names why this thread cannot be packaged.
        "thread_transfer_failed" if status >= 500 => "The thread transfer failed.",
        "profile_devices_error" => "The profile devices could not be read.",
        "profile_identity_error" => "The profile identity could not be read or saved.",
        "profile_stats_error" => "The profile statistics could not be read.",
        "schedule_failed" => "The schedule operation failed.",
        "read_failure" => "The host database read failed.",
        "project_conflict" => "The project could not be saved. Reload it and try again.",
        _ => return None,
    })
}

/// How long a client should wait before repeating a refusal that passes, in
/// seconds: the hints the Node host sent.
fn retry_after_seconds(status: u16, code: &str, detail: &str) -> Option<u64> {
    match (status, code) {
        (429, "host_resource_busy")
        | (503, "persistence_contaminated" | "persistence_unavailable") => Some(1),
        (
            503,
            "git_admission_queue_full" | "git_admission_wait_timeout" | "git_admission_cancelled",
        ) => {
            // As long as the scheduler itself would wait for a place.
            let waited = detail
                .split_once("timed out after ")
                .and_then(|(_, rest)| rest.split_once("ms"))
                .and_then(|(ms, _)| ms.parse::<u64>().ok());
            let ms = waited.unwrap_or(if detail.contains("(class checkout,") {
                DEFAULT_CHECKOUT_WAIT_TIMEOUT_MS
            } else {
                DEFAULT_ADMISSION_WAIT_TIMEOUT_MS
            });
            Some(ms.div_ceil(1_000).max(1))
        }
        _ => None,
    }
}

/// Why GitHub could not be read or written, when the failure is one a client can
/// act on. Each sentence is rebuilt from the repository or login it names, so
/// nothing else a tool printed (paths, addresses, credentials) goes with it.
pub(super) fn github_failure(detail: &str) -> Option<String> {
    for (rule, sentence) in GITHUB_FAILURES.iter() {
        if let Some(found) = rule.captures(detail) {
            let name = found.get(1).map_or("", |name| name.as_str());
            return Some(sentence.replace("{}", name));
        }
    }
    None
}

static GITHUB_FAILURES: LazyLock<Vec<(Regex, &str)>> = LazyLock::new(|| {
    [
        (
            r"^None of the signed-in GitHub accounts can access ([\w.-]+(?:/[\w.-]+){1,2})\. Run ",
            "None of the signed-in GitHub accounts can access {}. Run \"gh auth login\" with an account that can, or check the remote.",
        ),
        (
            r#"^Couldn't access the GitHub account "([\w-]+)""#,
            "Couldn't access the GitHub account \"{}\". Run \"gh auth login\" and try again.",
        ),
        (
            r"Could not resolve to a Repository with the name '([\w.-]+/[\w.-]+)'",
            "The current GitHub account can't access {}, or it doesn't exist.",
        ),
        (
            r"(?i)\bAPI rate limit (?:already )?exceeded for \b|\bexceeded a secondary rate limit\b",
            "GitHub's rate limit was reached. Try again later.",
        ),
        (
            r"(?m)^error connecting to [\w.-]+$",
            "Source host request failed. Check its connection and login.",
        ),
    ]
    .into_iter()
    .filter_map(|(pattern, sentence)| Some((Regex::new(pattern).ok()?, sentence)))
    .collect()
});

/// A project file action the host refused, in a sentence that holds nothing but
/// its own words and a path inside the project.
fn is_file_refusal(detail: &str) -> bool {
    const SENTENCES: [&str; 14] = [
        "Name cannot be empty.",
        "Name cannot contain path separators.",
        "Invalid name.",
        "Invalid path.",
        "Invalid null byte in path.",
        "Path traversal is not allowed.",
        "Path escapes the project root.",
        "The path could not be verified inside the project.",
        "Symbolic links are not allowed for project mutations.",
        "A new entry must have a path.",
        "The project root cannot be renamed.",
        "The project root cannot be moved.",
        "The project root cannot be deleted.",
        "Folders cannot be moved into themselves.",
    ];
    SENTENCES.contains(&detail)
        || detail
            .strip_prefix("An entry already exists at ")
            .and_then(|rest| rest.strip_suffix('.'))
            .or_else(|| detail.strip_prefix("ENOENT: No such file or directory: "))
            .is_some_and(is_project_relative)
}

/// Whether `path` cannot name anything outside the project: not absolute on any
/// platform, no parent step, and nothing that could carry more text.
fn is_project_relative(path: &str) -> bool {
    !path.is_empty()
        && path.len() <= 1_024
        && !path.starts_with('/')
        && !path.contains(['\\', ':'])
        && !path.chars().any(char::is_control)
        && path.split('/').all(|part| part != "..")
}

/// Replace internal detail in an error response, keeping status and code.
pub(crate) fn withhold_internal_detail(route: &str, mut response: V3Response) -> V3Response {
    if response.status < 400 || response.file.is_some() {
        return response;
    }
    let Ok(body) = serde_json::from_slice::<Value>(&response.body) else {
        return response;
    };
    let Some(code) = body["error"]["code"].as_str() else {
        return response;
    };
    let detail = body["error"]["message"].as_str().unwrap_or_default();
    if let Some(seconds) = retry_after_seconds(response.status, code, detail) {
        response
            .headers
            .push(("Retry-After".to_owned(), seconds.to_string()));
    }
    let Some(public) = public_message(response.status, code) else {
        let shown = without_credentials(detail, &CREDENTIALS[..CREDENTIALS.len().min(2)]);
        return if shown == detail {
            response
        } else {
            with_message(response, body, &shown)
        };
    };
    let refused = matches!(code, "supervisor_bridge_error" | "supervisor_error")
        && (detail == GIT_MISSING || is_file_refusal(detail));
    if detail == public || refused {
        return response;
    }
    eprintln!(
        "[poracode-hostd] remote {route} failed with {} {code}: {}",
        response.status,
        loggable(detail)
    );
    with_message(response, body, public)
}

fn with_message(mut response: V3Response, mut body: Value, message: &str) -> V3Response {
    body["error"]["message"] = Value::from(message);
    response.body = body.to_string().into_bytes();
    if response.content_length.is_some() {
        response.content_length = Some(response.body.len());
    }
    response
}

fn without_credentials(text: &str, rules: &[(Regex, &str)]) -> String {
    rules
        .iter()
        .fold(text.to_owned(), |text, (rule, replacement)| {
            rule.replace_all(&text, *replacement).into_owned()
        })
}

/// Credentials that the shared redactors do not look for. The first two, a
/// sign-in inside an address and a known token shape, never match plain wording.
static CREDENTIALS: LazyLock<Vec<(Regex, &str)>> = LazyLock::new(|| {
    [
        (
            r#"(?i)([a-z][a-z0-9+.-]{0,31}://)[^/\s"'?#]*@"#,
            "${1}[redacted]@",
        ),
        (
            r"(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{20,}|sk-[A-Za-z0-9_-]{20,})",
            "[redacted]",
        ),
        (
            r#"(?i)((?:password|passwd|pwd|secret|token|api[_-]?key|credential)["']?\s*[:=]\s*["']?)[^\s"',;&]+"#,
            "${1}[redacted]",
        ),
    ]
    .into_iter()
    .filter_map(|(pattern, replacement)| Some((Regex::new(pattern).ok()?, replacement)))
    .collect()
});

/// The detail as the host log may keep it: unchanged unless it holds something
/// that reads as a secret.
pub(crate) fn loggable(detail: &str) -> String {
    let scrubbed = without_credentials(detail, &CREDENTIALS);
    crate::host_admin::redact_diagnostic_line(&crate::diagnostics::redact(&scrubbed))
}
