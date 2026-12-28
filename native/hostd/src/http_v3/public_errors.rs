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

/// What the source-control code itself words for the person reviewing.
const FORGE_REFUSALS: [&str; 40] = [
    "A review or comment body is required.",
    "Attach only image or video files inside the checkout.",
    "Configure credentials scoped to this exact source host in the project's runtime.",
    "Could not read pull request merge queue state.",
    "Git is required to generate Azure patches.",
    "GitHub CLI (gh) is not installed or not on PATH. Install it from https://cli.github.com",
    "GitHub CLI is not authenticated. Run \"gh auth login\" in the terminal.",
    "GitHub returned an unreadable repository list.",
    "Multiple source remotes are configured. Set the branch upstream before reviewing.",
    "Only your own comments on this pull request can be edited.",
    "Select a guide writer that supports an enforced read-only workspace.",
    "Some line comments were posted, but the review did not finish. Refresh before submitting again.",
    "Source host login configuration could not be read.",
    "Source host must be an HTTPS URL without credentials.",
    "Source host pagination did not complete. Narrow the review query.",
    "Source host request failed. Check its connection and login.",
    "That commit is not part of this pull request. Refresh and choose a commit from its history.",
    "That file is not part of the pull request.",
    "That label does not exist in this repository. Refresh the label list and try again.",
    "The WSL source host helper is not installed.",
    "The guide did not cover every changed file or contained an invalid excerpt. Rewrite the guide.",
    "The pull request changed after these line comments were drafted. Refresh and check them before submitting.",
    "The pull request head changed or is unavailable. Refresh and review it before merging.",
    "The review was submitted, but its comment failed. Refresh before posting the comment separately.",
    "The selected repository no longer matches this project's source remote. Refresh before continuing.",
    "The selected source account does not match the project's remote.",
    "The source credential belongs to a different account. Select the correct account and retry.",
    "The source host did not answer in time.",
    "The source host omitted this file's diff content. Open the review on its source host.",
    "The source host rejected the merge. Refresh the pull request before retrying.",
    "The source host returned a link outside the selected API.",
    "The source host returned an invalid response. Update the integration or open the review on its source host.",
    "The workflow file is not valid YAML.",
    "This comment changed while you were editing it. Refresh before saving.",
    "This host cannot run a review guide writer.",
    "This project has no supported source-host remote.",
    "This source host does not support safe automatic merge.",
    "Use a checkout-relative attachment path.",
    "WSL bridge unavailable for source control.",
    "You have an unfinished review on the source host. Submit or discard it there before submitting this one.",
];

/// Why GitHub could not be read or written, when the failure is one a client can
/// act on. Each sentence is rebuilt from the name or the single-line server
/// reason it matched, so nothing else a tool printed (paths, addresses,
/// credentials) goes with it.
pub(super) fn github_failure(detail: &str) -> Option<String> {
    if FORGE_REFUSALS.contains(&detail) {
        return Some(detail.to_owned());
    }
    for (rule, sentence) in GITHUB_FAILURES.iter() {
        if let Some(found) = rule.captures(detail)
            && found.get(1).is_none_or(|name| name.len() <= 300)
        {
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
            r#"(?m)^error connecting to [\w.-]+$|^(?:Get|Post|Put|Patch|Delete) "https?://[^"]+": "#,
            "Source host request failed. Check its connection and login.",
        ),
        (
            r"^This operation is not supported by the ([\w -]+) integration\. Open the review on its source host\.$",
            "This operation is not supported by the {} integration. Open the review on its source host.",
        ),
        (
            r"^Source control command (\w+) failed\. Check its installation and host login\.$",
            "Source control command {} failed. Check its installation and host login.",
        ),
        (
            r"^Source host ([\w.:-]+ returned HTTP \d{3})\.$",
            "Source host {}.",
        ),
        (
            r"^Pull request (#\d+) was created, but marking it as draft failed\. ",
            "Pull request {} was created, but marking it as draft failed. Refresh before changing its state.",
        ),
        (
            r#"a pull request for branch "([\w./#-]+)" into branch "[\w./#-]+" already exists"#,
            "A pull request for {} already exists.",
        ),
        // The refusal in GitHub's own words, which gh ends with the operation
        // or the status. These come from the server, never from this computer.
        (
            r"GraphQL: (?:Review )?([A-Za-z][\w ,.;:'#/-]+?)\.? \([a-z]\w*(?:\.\w+)*\)",
            "GitHub: {}.",
        ),
        (
            r"(?m)^gh: ([A-Za-z][\w ,.;:'#/-]+?)\.? \(HTTP 4\d\d\)$",
            "GitHub: {}.",
        ),
        (
            r"(?m)^X (Cannot update PR branch due to conflicts)$",
            "GitHub: {}.",
        ),
        (
            r"(?m)^X Pull request \S+ is not mergeable: ([a-z][\w ,'-]+)\.$",
            "This pull request can't be merged: {}.",
        ),
        (
            r"(?m)^(?:failed to update [^\n]+: )?'([\w .:/-]+)' not found$",
            "GitHub has no \"{}\" in this repository.",
        ),
    ]
    .into_iter()
    .filter_map(|(pattern, sentence)| Some((Regex::new(pattern).ok()?, sentence)))
    .collect()
});

/// Host-worded Git and worktree refusals that contain no host path or secret.
const GIT_REFUSALS: [&str; 11] = [
    GIT_MISSING,
    "Cannot create a default worktree path without a branch name",
    "Cannot remove the main worktree.",
    "A worktree owner requires a frozen branch source",
    "A frozen source branch requires createBranch to be true.",
    "A frozen source branch requires a new branch name.",
    "A frozen worktree source requires a full commit hash",
    "An expected worktree owner requires a branch",
    "The selected WSL project folder is unavailable.",
    "The repository or folder name is not valid.",
    "GitHub is not available.",
];

/// Why a Git or worktree operation failed, when the failure can be explained
/// without echoing host paths or credentials. Returns `(http_status, message)`:
/// `422` for definite pre-effect refusals, `500` for mid-operation, rollback,
/// or timeout failures whose mutation outcome is uncertain (without marking the
/// host transport offline as `502` would).
pub(super) fn git_failure(detail: &str) -> Option<(u16, String)> {
    // Compound partial-state warnings take precedence so an inner Git error
    // never drops the host's stash/detached/rollback warning or downgrades an
    // uncertain outcome to 422.
    if detail.contains("Pull did not complete. Your local changes remain in a Poracode stash.") {
        return Some((
            500,
            "Pull did not complete. Your local changes remain in a Poracode stash.".to_owned(),
        ));
    }
    if detail.contains("The other worktree stays detached") {
        return Some((
            500,
            "The Git operation failed, and the other worktree remains detached. Refresh the repository before retrying."
                .to_owned(),
        ));
    }
    if detail.contains("Rollback left ") {
        return Some((
            500,
            "The Git operation failed and automatic rollback did not complete cleanly. Refresh and check for leftover branches or worktrees."
                .to_owned(),
        ));
    }
    if GIT_REFUSALS.contains(&detail) {
        return Some((422, detail.to_owned()));
    }
    for (status, rule, sentence) in GIT_FAILURES.iter() {
        if let Some(found) = rule.captures(detail) {
            let captured = found.get(1).map_or("", |m| m.as_str());
            if captured.starts_with('/') || captured.contains("..") {
                continue;
            }
            return Some((*status, sentence.replace("{}", captured)));
        }
    }
    None
}

static GIT_FAILURES: LazyLock<Vec<(u16, Regex, &'static str)>> = LazyLock::new(|| {
    [
        (
            422,
            r"(?i)fatal: invalid reference: HEAD(?:\s|$)|You do not have the initial commit yet|not a valid object name:?\s*(?:['\x22]HEAD['\x22]|HEAD(?:\s|$|\.))",
            "This repository has no commits yet. Make an initial commit first.",
        ),
        (
            422,
            r"fatal: invalid reference: ([\w./@-]{1,200})(?:\s|$)",
            "Git could not find branch or commit \"{}\".",
        ),
        (
            422,
            r"(?i)fatal: invalid reference:",
            "Git could not find the selected branch or commit.",
        ),
        (
            422,
            r"(?i)fatal: a branch named '([\w./@-]{1,200})' already exists",
            "A branch named \"{}\" already exists.",
        ),
        (
            422,
            r"(?i)fatal: '([\w./@-]{1,200})' is already (?:used by worktree|checked out) at ",
            "Branch \"{}\" is already checked out in another worktree.",
        ),
        (
            422,
            r"(?i)already registered worktree",
            "A stale worktree is still registered at that path. Prune worktrees and try again.",
        ),
        (
            422,
            r"(?i)fatal: '[^'\r\n]+' already exists(?:\s|$|\.)",
            "The target directory already exists.",
        ),
        (
            500,
            r"(?i)Filename too long|File name too long",
            "A file path in this repository exceeds the system path length limit. Enable OS long paths or choose a shorter worktree location.",
        ),
        (
            422,
            r"(?i)detected dubious ownership in repository",
            "Git refused to open this repository because of folder ownership (safe.directory).",
        ),
        (
            422,
            r"(?i)not a git repository",
            "This folder is not a Git repository.",
        ),
        (
            500,
            r"(?i)Another git process seems to be running|Unable to create '[^'\r\n]*\.lock': File exists",
            "Another Git process is holding a lock in this repository. Wait for it to finish or remove the stale lock file.",
        ),
        (
            500,
            r"(?i)cannot lock ref\b",
            "Git could not update the branch reference because of a conflicting or locked ref.",
        ),
        (
            500,
            r"(?i)You need to resolve your current index first|unmerged files",
            "Resolve uncommitted merge conflicts before continuing.",
        ),
        (
            422,
            r"(?i)is not a valid branch name|not a valid object name",
            "The selected branch or commit name is not valid.",
        ),
        (
            422,
            r#"^Unable to resolve home directory for WSL distro "([^"\r\n/\\:]{1,200})"$"#,
            "Could not resolve the home directory for WSL distribution \"{}\".",
        ),
        (
            422,
            r"^WSL execution is only supported on Windows\b",
            "WSL projects are only supported on Windows.",
        ),
        (
            500,
            r"(?i)No space left on device|There is not enough space on the disk",
            "Not enough disk space to complete the Git operation.",
        ),
        (
            422,
            r"(?i)Permission denied \((?:publickey|password|keyboard-interactive|gssapi)|Could not read from remote repository",
            "Git could not authenticate with the remote repository. Check your SSH key or credentials.",
        ),
        (
            422,
            r"^Failed to create worktree directory ",
            "The worktree directory could not be created. Check your worktree location setting and permissions.",
        ),
        (
            500,
            r"(?i)Permission denied|Access is denied|os error 5\b",
            "Permission denied while running Git. Check folder permissions or programs locking files in the checkout.",
        ),
        (
            500,
            r"(?i)Cannot save the current (?:index|worktree) state",
            "Git could not save the current working tree state. Resolve uncommitted conflicts or check disk space and permissions.",
        ),
        (
            500,
            r"(?i)hook declined|post-checkout hook|pre-commit hook|commit-msg hook",
            "A Git hook failed and stopped the operation.",
        ),
        (
            500,
            r"(?i)Could not reset index file to revision",
            "Git could not check out all files. Check the host log for details.",
        ),
        (
            500,
            r"^Git ([a-z][a-z-]{0,31}) failed: (?:git|wsl\.exe) timed out after \d+ms$",
            "Git {} timed out.",
        ),
    ]
    .into_iter()
    .filter_map(|(status, pattern, sentence)| Some((status, Regex::new(pattern).ok()?, sentence)))
    .collect()
});

/// A project file action the host refused, in a sentence that holds nothing but
/// its own words and a path inside the project.
fn is_file_refusal(detail: &str) -> bool {
    const SENTENCES: [&str; 15] = [
        "Name cannot be empty.",
        "Name cannot contain path separators.",
        "Invalid name.",
        "Invalid path.",
        "Invalid null byte in path.",
        "Path traversal is not allowed.",
        "Path escapes the project root.",
        "The path could not be verified inside the project.",
        "The selected WSL project folder is unavailable.",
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
