//! How Gemini CLI's ACP mode differs from the standard.

use std::sync::LazyLock;

use regex::Regex;
use serde_json::Value;

/// Under `--acp` Gemini still counts as interactive, so its shell tool would
/// run in a PTY whose styled output the protocol cannot carry: the command
/// output arrives empty.
pub(super) const ENV: &[(&str, &str)] = &[("GEMINI_PTY_INFO", "child_process")];

static QUOTA: LazyLock<Option<Regex>> = LazyLock::new(|| {
    Regex::new(r"(?i)quota|rate.?limit|resource_exhausted|\b429\b|too many requests").ok()
});

static BLOCKED: LazyLock<Option<Regex>> = LazyLock::new(|| {
    Regex::new(
        r"(?i)safety|blocked|recitation|prohibited_content|finish[_ ]?reason.*(?:safety|recitation|blocklist|prohibited|spii)",
    )
    .ok()
});

static REJECTED: LazyLock<Option<Regex>> = LazyLock::new(|| {
    Regex::new(
        r"(?i)invalid api key|api_key_invalid|unauthenticated|authentication(?: failed| required)|unauthorized|permission_denied|\b401\b|\b403\b|credentials?.*(?:missing|invalid|expired)|oauth.*(?:expired|invalid|failed)|login required",
    )
    .ok()
});

/// Gemini reports rejected keys and OAuth sign-ins with its own errors rather
/// than `auth_required`.
pub(super) fn rejected_sign_in(message: &str, data: Option<&Value>) -> Option<bool> {
    let data = data.unwrap_or(&Value::Null);
    let status = |key: &str| {
        data[key]
            .as_u64()
            .or_else(|| data[key].as_str()?.trim().parse().ok())
    };
    if matches!(status("status").or_else(|| status("code")), Some(401 | 403)) {
        return Some(true);
    }
    let fields = ["message", "details", "detail", "error"];
    std::iter::once(message)
        .chain(fields.iter().filter_map(|key| data[*key].as_str()))
        .any(|text| REJECTED.as_ref().is_some_and(|r| r.is_match(text)))
        .then_some(true)
}

/// Gemini CLI can catch a model, safety or sign-in failure itself and still end
/// the turn with no reply. Only its stderr says why.
pub(super) fn empty_response_error(stderr: &str) -> &'static str {
    let says =
        |pattern: &LazyLock<Option<Regex>>| pattern.as_ref().is_some_and(|r| r.is_match(stderr));
    if says(&REJECTED) {
        "Gemini authentication failed. Sign in again or verify your API key in settings."
    } else if says(&QUOTA) {
        "Gemini quota or rate limit was exceeded. Wait and try again, or switch models."
    } else if says(&BLOCKED) {
        "Gemini did not return a response because the output was filtered or blocked."
    } else {
        "Gemini ended the turn without returning a response. Check authentication or quota and try again."
    }
}

#[test]
fn an_empty_reply_is_explained_by_what_stderr_names() {
    for (stderr, message) in [
        (
            "Error: API_KEY_INVALID: API key not valid. Please pass a valid API key.",
            "Gemini authentication failed. Sign in again or verify your API key in settings.",
        ),
        (
            "RESOURCE_EXHAUSTED (429): Quota exceeded for model",
            "Gemini quota or rate limit was exceeded. Wait and try again, or switch models.",
        ),
        (
            "Response candidate finishReason: SAFETY",
            "Gemini did not return a response because the output was filtered or blocked.",
        ),
        // A rejected sign-in wins over a quota it mentions.
        (
            "quota lookup failed: 401",
            "Gemini authentication failed. Sign in again or verify your API key in settings.",
        ),
        (
            "",
            "Gemini ended the turn without returning a response. Check authentication or quota and try again.",
        ),
    ] {
        assert_eq!(empty_response_error(stderr), message, "{stderr}");
    }
}
