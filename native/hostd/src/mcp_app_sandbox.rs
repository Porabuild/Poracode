//! The sandbox page that MCP app views and authored HTML run in, and the
//! policy it is served under. It holds no app bytes, credentials or host API:
//! the client hands it the HTML after binding to its opaque window.
//!
//! The page and the policy rules are `src/shared/mcpAppSandbox.ts`; the tests
//! here hold this copy to it.

mod page;
#[cfg(test)]
mod tests;

use page::PAGE;
use serde_json::Value;
use url::Url;

pub(crate) const PATH: &str = "/mcp-apps/sandbox/v1";

const MAX_INLINE_VISUAL_BYTES: usize = 256 * 1024;
/// A longer `csp` query grants nothing.
const MAX_POLICY_BYTES: usize = 8192;
const MAX_ORIGINS: usize = 32;
const MAX_ORIGIN_BYTES: usize = 256;

pub(crate) fn page() -> String {
    PAGE.replace(
        "{{MAX_INLINE_VISUAL_BYTES}}",
        &MAX_INLINE_VISUAL_BYTES.to_string(),
    )
}

/// The response headers for `policy`, the client's `csp` query value.
pub(crate) fn headers(policy: Option<&str>) -> Vec<(String, String)> {
    let declared = policy
        .filter(|policy| !policy.is_empty() && policy.len() <= MAX_POLICY_BYTES)
        .and_then(|policy| serde_json::from_str(policy).ok())
        .unwrap_or(Value::Null);
    [
        (
            "Content-Security-Policy",
            content_security_policy(&declared),
        ),
        (
            "Permissions-Policy",
            "camera=(), microphone=(), geolocation=(), clipboard-read=(), clipboard-write=()"
                .to_owned(),
        ),
        ("Referrer-Policy", "no-referrer".to_owned()),
    ]
    .into_iter()
    .map(|(name, value)| (name.to_owned(), value))
    .collect()
}

fn content_security_policy(declared: &Value) -> String {
    let resources = origins(declared, "resourceDomains", false).join(" ");
    let listed = |key: &str, sockets: bool| {
        let listed = origins(declared, key, sockets).join(" ");
        if listed.is_empty() {
            "'none'".to_owned()
        } else {
            listed
        }
    };
    [
        // HTTP enforcement also makes the proxy opaque; neither frame shares
        // the host origin.
        "sandbox allow-scripts".to_owned(),
        "default-src 'none'".to_owned(),
        format!("script-src 'unsafe-inline' {resources}"),
        format!("style-src 'unsafe-inline' {resources}"),
        format!("img-src data: blob: {resources}"),
        format!("font-src data: {resources}"),
        format!("media-src data: blob: {resources}"),
        format!("connect-src {}", listed("connectDomains", true)),
        format!("frame-src {}", listed("frameDomains", false)),
        format!("base-uri {}", listed("baseUriDomains", false)),
        "object-src 'none'".to_owned(),
        "form-action 'none'".to_owned(),
    ]
    .join("; ")
}

/// CSP sources are origins, never directives a server supplies.
fn origins<'a>(declared: &'a Value, key: &str, sockets: bool) -> Vec<&'a str> {
    declared[key]
        .as_array()
        .filter(|entries| entries.len() <= MAX_ORIGINS)
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .filter(|origin| is_origin(origin, sockets))
        .collect()
}

fn is_origin(origin: &str, sockets: bool) -> bool {
    let schemes: &[&str] = if sockets {
        &["http://", "https://", "ws://", "wss://"]
    } else {
        &["http://", "https://"]
    };
    if origin.len() > MAX_ORIGIN_BYTES
        || origin
            .chars()
            .any(|c| c.is_whitespace() || c.is_control() || matches!(c, ';' | '\'' | '"' | '\\'))
        || !schemes.iter().any(|scheme| origin.starts_with(scheme))
    {
        return false;
    }
    Url::parse(&origin.replacen("://*.", "://wildcard.", 1)).is_ok_and(|url| {
        url.username().is_empty()
            && url.password().is_none()
            && url.path() == "/"
            && url.query().is_none()
            && url.fragment().is_none()
    })
}
