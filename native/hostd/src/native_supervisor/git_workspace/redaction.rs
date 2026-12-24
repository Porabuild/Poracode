//! Git output can echo remote URLs with credentials, forge tokens and
//! `Authorization` headers. Text from it that leaves the service or reaches a
//! log goes through here.

use std::sync::LazyLock;

use regex::{Captures, Regex};

const MAX_REDACTED_CHARS: usize = 300;

struct Rules {
    url: Regex,
    forge_token: Regex,
    /// The whole value of an `Authorization` key: schemes such as `Token` or
    /// `Digest` carry arbitrary text, so an unquoted value runs to the end of
    /// the line.
    authorization: Regex,
    /// `key: value` and `key=value` pairs whose key names a credential.
    assignment: Regex,
    bearer: Regex,
    opaque: Regex,
}

static RULES: LazyLock<Option<Rules>> = LazyLock::new(|| {
    Some(Rules {
        // The scheme is bounded and nothing anchors its start, so a URL after
        // a long run of word characters is still found.
        url: Regex::new(r"(?i)[a-z][a-z0-9+.-]{0,31}://\S+").ok()?,
        forge_token: Regex::new(
            r"(?-u:\b)(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{20,})(?-u:\b)",
        )
        .ok()?,
        authorization: Regex::new(
            r#"(?i)(["']?[a-z0-9_-]{0,40}authorization["']?)([ \t]*[:=][ \t]*)("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|(?:bearer|basic)[ \t]+[^\s"',}]+|[^\r\n}]+)"#,
        )
        .ok()?,
        assignment: Regex::new(
            r#"(?i)(["']?[a-z0-9_-]{0,40}(?:authorization|bearer|token|password|passwd|secret|api[_-]?key|credential)[a-z0-9_-]{0,40}["']?)(\s*[:=]\s*)(?:(?:bearer|basic)\s+)?("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|["']?[^\s"',}]+)"#,
        )
        .ok()?,
        bearer: Regex::new(r#"(?i)(?-u:\b)(bearer)(\s+)[^\s"',}]+"#).ok()?,
        opaque: Regex::new(r"[A-Za-z0-9+/_=-]{40,}").ok()?,
    })
});

/// Keep the key, the separator and the value's quotes; replace only the value.
fn redact_value(found: &Captures<'_>) -> String {
    let value = &found[3];
    let quote = value
        .chars()
        .next()
        .filter(|first| matches!(first, '"' | '\''));
    let closing = quote.filter(|quote| value.len() > 1 && value.ends_with(*quote));
    let mut out = format!("{}{}", &found[1], &found[2]);
    out.extend(quote);
    out.push_str("<redacted>");
    out.extend(closing);
    out
}

/// One line that is safe to show or log: secrets and URLs removed, whitespace
/// collapsed, and the length capped.
pub(crate) fn redact_git_error(raw: &str) -> String {
    // Without its rules nothing can be vouched for.
    let Some(rules) = RULES.as_ref() else {
        return "<redacted>".to_owned();
    };
    let text = rules.url.replace_all(raw, "<url>");
    let text = rules.forge_token.replace_all(&text, "<redacted>");
    let text = rules.authorization.replace_all(&text, redact_value);
    let text = rules.assignment.replace_all(&text, redact_value);
    let text = rules.bearer.replace_all(&text, "${1}${2}<redacted>");
    let text = rules.opaque.replace_all(&text, "<redacted>");
    let mut line = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if let Some((end, _)) = line.char_indices().nth(MAX_REDACTED_CHARS) {
        line.truncate(end);
        line.push('…');
    }
    line
}

/// The user-facing part of a failed fetch: git's own `fatal:` or `error:`
/// text, without what precedes it.
pub(super) fn redact_fetch_problem_message(raw: &str) -> String {
    let line = redact_git_error(raw);
    let start = ["fatal:", "error:"]
        .iter()
        .flat_map(|marker| line.match_indices(marker))
        .map(|(at, _)| at)
        .filter(|at| {
            !line[..*at]
                .chars()
                .next_back()
                .is_some_and(|before| before.is_ascii_alphanumeric() || before == '_')
        })
        .min();
    match start {
        Some(start) => line[start..].to_owned(),
        None => line,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn urls_are_removed_with_their_credentials() {
        assert_eq!(
            redact_git_error(
                "unable to access 'https://user:pw@example.com/x.git?token=SECRET123' and https://example.com/r"
            ),
            "unable to access '<url> and <url>"
        );
        let long = format!("{}://user:pw@host/x end", "a".repeat(80));
        assert!(!redact_git_error(&long).contains("user:pw"));
    }

    #[test]
    fn tokens_and_opaque_runs_are_removed() {
        let logged = redact_git_error(&format!(
            "a ghp_{} b github_pat_{} c glpat-{} d {} e",
            "A1b2C".repeat(6),
            "x".repeat(30),
            "y".repeat(24),
            "0123456789abcdef".repeat(4),
        ));
        assert_eq!(
            logged,
            "a <redacted> b <redacted> c <redacted> d <redacted> e"
        );
    }

    #[test]
    fn credential_assignments_keep_their_key_and_lose_their_value() {
        for (input, expected) in [
            ("token=abc123", "token=<redacted>"),
            ("password: hunter2", "password: <redacted>"),
            ("Authorization: Bearer xyz", "Authorization: <redacted>"),
            (
                "Authorization: Basic dXNlcjpwdw==",
                "Authorization: <redacted>",
            ),
            (
                "Authorization: Token my-short-secret",
                "Authorization: <redacted>",
            ),
            (
                r#"authorization=Digest username="u", response="abc""#,
                "authorization=<redacted>",
            ),
            (
                r#""access_token": "abc""#,
                r#""access_token": "<redacted>""#,
            ),
            ("'refresh_token'='abc'", "'refresh_token'='<redacted>'"),
            ("client_secret: abc", "client_secret: <redacted>"),
            ("X-Api-Key: abc", "X-Api-Key: <redacted>"),
            (
                "AWS_SECRET_ACCESS_KEY=abc",
                "AWS_SECRET_ACCESS_KEY=<redacted>",
            ),
            (
                r#""password": "correct horse \"battery\" staple""#,
                r#""password": "<redacted>""#,
            ),
            (r#"password: "unterminated"#, r#"password: "<redacted>"#),
            (
                "sent Bearer abc.def-ghi header",
                "sent Bearer <redacted> header",
            ),
        ] {
            assert_eq!(redact_git_error(input), expected, "{input}");
        }
        assert_eq!(
            redact_git_error("fatal: x\nAuthorization: Negotiate YII=\nnext line"),
            "fatal: x Authorization: <redacted> next line"
        );
    }

    #[test]
    fn ordinary_messages_are_unchanged() {
        for message in [
            "fatal: could not read Username",
            "Permission denied (publickey).",
            "remote: Invalid username or password.",
            "the token expired and the secret rotated",
            "error: key_exchange failed: no matching host key type",
            "couldn't resolve host 'example.com' (abc1234)",
        ] {
            assert_eq!(redact_git_error(message), message);
        }
    }

    #[test]
    fn a_long_message_is_cut_between_characters() {
        let cut = redact_git_error(&"é ".repeat(400));
        assert_eq!(cut.chars().count(), 301);
        assert!(cut.ends_with('…'));
        let exact = "ab ".repeat(100);
        assert_eq!(redact_git_error(&exact), exact.trim_end());
    }

    #[test]
    fn a_fetch_problem_starts_at_gits_own_diagnostic() {
        assert_eq!(
            redact_fetch_problem_message("From there\nfatal: could not fetch"),
            "fatal: could not fetch"
        );
        assert_eq!(redact_fetch_problem_message("myerror: x"), "myerror: x");
    }
}
