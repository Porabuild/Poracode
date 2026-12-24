//! How Gemini CLI's ACP mode differs from the standard.

use std::sync::LazyLock;

use regex::Regex;
use serde_json::Value;

/// Under `--acp` Gemini still counts as interactive, so its shell tool would
/// run in a PTY whose styled output the protocol cannot carry: the command
/// output arrives empty.
pub(super) const ENV: &[(&str, &str)] = &[("GEMINI_PTY_INFO", "child_process")];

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
