//! Quota failures Antigravity reports as reply or tool text before it retries
//! the prompt, indefinitely.

use std::sync::LazyLock;

use regex::Regex;

static FAILURE: LazyLock<Option<Regex>> = LazyLock::new(|| {
    Regex::new(
        r#"(?i)^(?:(?:Encountered retryable error from model provider:\s*)?Agent execution terminated due to error\.\s*\("([^"\r\n]+)"\)|([^"\r\n]+))$"#,
    )
    .ok()
});
static QUOTA_CODE: LazyLock<Option<Regex>> =
    LazyLock::new(|| Regex::new(r"(?i)^request failed \(code 429\):\s*(.+)$").ok());

pub(super) fn parse(text: &str) -> Option<String> {
    let found = FAILURE.as_ref()?.captures(text.trim())?;
    let detail = found.get(1).or_else(|| found.get(2))?.as_str();
    if let Some(quota) = QUOTA_CODE.as_ref().and_then(|r| r.captures(detail)) {
        return Some(super::acp_errors::reply_detail(&quota[1]));
    }
    detail
        .to_ascii_lowercase()
        .starts_with("individual quota reached.")
        .then(|| super::acp_errors::reply_detail(detail))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn quota_failures_are_read_out_of_the_retry_wrapper() {
        let text = r#"Encountered retryable error from model provider: Agent execution terminated due to error. ("request failed (code 429): Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 1h33m48s.")"#;
        let message = parse(text).unwrap_or_default();
        assert!(
            message.starts_with("Individual quota reached."),
            "{message}"
        );
        assert!(super::super::acp_errors::is_fatal_quota(&message));
        // The same words quoted in a longer line are the model talking.
        assert_eq!(parse(&format!("4963: '{text}',")), None);
        assert_eq!(parse("Here is the fix for your bug."), None);
    }
}
