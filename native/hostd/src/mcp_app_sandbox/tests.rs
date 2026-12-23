#![allow(clippy::unwrap_used, clippy::expect_used)]

use serde_json::json;

use super::*;

const SHARED: &str = include_str!("../../../../src/shared/mcpAppSandbox.ts");

#[test]
fn the_page_and_path_match_the_shared_ones() {
    let template = SHARED
        .split_once("MCP_APP_SANDBOX_HTML = `")
        .and_then(|(_, rest)| rest.rsplit_once("`;"))
        .expect("shared sandbox page")
        .0
        .replace("${MAX_INLINE_VISUAL_BYTES}", &(256 * 1024).to_string());
    assert_eq!(page(), template);
    assert!(SHARED.contains(&format!("MCP_APP_SANDBOX_PATH = \"{PATH}\"")));
    let visuals = include_str!("../../../../src/shared/inlineVisuals.ts");
    assert!(visuals.contains("MAX_INLINE_VISUAL_BYTES = 256 * 1024;"));
}

fn policy(declared: &Value) -> String {
    headers(Some(&declared.to_string()))[0].1.clone()
}

#[test]
fn only_declared_origins_are_granted() {
    let policy = policy(&json!({
        "connectDomains": ["https://api.example.com", "wss://events.example.com"],
        "resourceDomains": ["https://*.example.com"],
        "frameDomains": ["https://frames.example.com"],
        "baseUriDomains": ["https://base.example.com"],
    }));
    assert!(policy.starts_with("sandbox allow-scripts; default-src 'none';"));
    for directive in [
        "connect-src https://api.example.com wss://events.example.com",
        "script-src 'unsafe-inline' https://*.example.com",
        "frame-src https://frames.example.com",
        "base-uri https://base.example.com",
    ] {
        assert!(policy.contains(directive), "{directive}: {policy}");
    }
    for never in [
        "allow-same-origin",
        "allow-popups",
        "allow-top-navigation",
        "'self'",
    ] {
        assert!(!policy.contains(never), "{never}");
    }
}

#[test]
fn anything_that_is_not_a_plain_origin_grants_nothing() {
    for domain in [
        "*",
        "'self'",
        "data:",
        "file:///etc/passwd",
        "https://good.test; connect-src *",
        "https://good.test\nhttps://other.test",
        "https://user:secret@example.com",
        "https://example.com/path",
        "https://example.com?query",
        "https://example.com#fragment",
        "https://bad\\host.test",
    ] {
        let policy = policy(&json!({ "connectDomains": [domain] }));
        assert!(policy.contains("connect-src 'none'"), "{domain}: {policy}");
    }
    let sockets = policy(&json!({ "resourceDomains": ["wss://events.example.com"] }));
    assert!(
        sockets.contains("script-src 'unsafe-inline' ;"),
        "{sockets}"
    );
    let too_many = vec!["https://a.example.com"; MAX_ORIGINS + 1];
    let long = format!(
        "{{\"connectDomains\":[\"https://a.test\"]}}{}",
        " ".repeat(8192)
    );
    for policy in [
        headers(None)[0].1.clone(),
        headers(Some("not json"))[0].1.clone(),
        headers(Some(&long))[0].1.clone(),
        policy(&json!({ "connectDomains": too_many })),
    ] {
        assert!(policy.contains("connect-src 'none'"), "{policy}");
        assert!(policy.contains("frame-src 'none'"), "{policy}");
    }
}
