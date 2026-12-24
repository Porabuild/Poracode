//! fx reads MCP servers from `~/.fx/mcp.json`. It reports one invalid entry as
//! an invalid profile, so every option it would refuse is refused here.

use std::collections::{BTreeMap, HashSet};
use std::path::PathBuf;

use serde_json::{Map, Value, json};
use url::Url;

use crate::native_supervisor::mcp::native_setup::{
    ConfigFormat, ConfigLocation, JsonFormat, NativeMcpSupport, config_file,
};
use crate::native_supervisor::user_mcp::{UserMcpServer, UserMcpTransport};

pub(super) const NATIVE_MCP: NativeMcpSupport = NativeMcpSupport {
    config_path,
    format: ConfigFormat::Json(JsonFormat {
        comments: false,
        tables: &["mcpServers", "mcp"],
        defaults: &[],
    }),
    entry,
    profiles: None,
};

const MAX_TIMEOUT_MS: u64 = 4_294_967_295;

const RESERVED_HEADERS: [&str; 12] = [
    "accept",
    "accept-encoding",
    "connection",
    "content-length",
    "content-type",
    "host",
    "last-event-id",
    "mcp-method",
    "mcp-name",
    "mcp-protocol-version",
    "mcp-session-id",
    "transfer-encoding",
];

fn config_path(location: &ConfigLocation<'_>) -> Option<PathBuf> {
    if location.distro.is_some() {
        return None;
    }
    config_file(&location.user_home()?, &[".fx", "mcp.json"])
}

fn entry(server: &UserMcpServer) -> Result<Value, &'static str> {
    if !server.disabled_tools.is_empty() {
        return Err("Tool restrictions are not supported by native setup");
    }
    if server.timeout_ms > MAX_TIMEOUT_MS {
        return Err("Timeout is too long for native setup");
    }
    let mut entry = Map::new();
    match &server.transport {
        UserMcpTransport::Sse { .. } => return Err("SSE is not supported by native setup"),
        UserMcpTransport::Stdio { cwd: Some(_), .. } => {
            return Err("Working directory is not supported by native setup");
        }
        UserMcpTransport::Stdio {
            command, args, env, ..
        } => {
            entry.insert("command".into(), json!(command));
            if !args.is_empty() {
                entry.insert("args".into(), json!(args));
            }
            if !env.is_empty() {
                entry.insert("env".into(), json!(env));
            }
        }
        UserMcpTransport::Http { url, headers } => {
            check_endpoint(url)?;
            check_headers(headers)?;
            entry.insert("type".into(), json!("http"));
            entry.insert("url".into(), json!(url));
            if !headers.is_empty() {
                entry.insert("headers".into(), json!(headers));
            }
        }
    }
    entry.insert("startup_timeout_ms".into(), json!(server.timeout_ms));
    entry.insert("operation_timeout_ms".into(), json!(server.timeout_ms));
    Ok(Value::Object(entry))
}

fn check_endpoint(url: &str) -> Result<(), &'static str> {
    const INSECURE: &str = "Insecure HTTP endpoints are not supported by native setup";
    let url = Url::parse(url.trim()).map_err(|_| INSECURE)?;
    if !url.username().is_empty() || url.password().is_some() || url.fragment().is_some() {
        return Err("Credentials or fragments in URLs are not supported by native setup");
    }
    // A default port does not count: fx wants it spelled out.
    let local_http = url.scheme() == "http"
        && url.port().is_some()
        && matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"));
    if url.scheme() != "https" && !local_http {
        return Err(INSECURE);
    }
    Ok(())
}

fn check_headers(headers: &BTreeMap<String, String>) -> Result<(), &'static str> {
    const UNSENDABLE: &str = "Headers fx cannot send are not supported by native setup";
    let mut seen = HashSet::new();
    for (name, value) in headers {
        let lower = name.to_lowercase();
        if lower == "authorization" {
            return Err("Authorization headers are not supported by native setup");
        }
        if RESERVED_HEADERS.contains(&lower.as_str()) || lower.starts_with("mcp-param-") {
            return Err("Reserved headers are not supported by native setup");
        }
        let token = !name.is_empty()
            && name
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"!#$%&'*+-.^_`|~".contains(&b));
        let control = value.bytes().any(|b| (b < 0x20 && b != b'\t') || b == 0x7f);
        if !token || control || !seen.insert(lower) {
            return Err(UNSENDABLE);
        }
    }
    Ok(())
}

#[cfg(test)]
#[allow(clippy::expect_used)]
mod tests {
    use std::path::Path;

    use super::super::native_mcp_support::test_support::{self, http, map, server, sse, stdio};
    use super::*;

    fn refusal(server: &UserMcpServer) -> &'static str {
        entry(server).expect_err("refused")
    }

    #[test]
    fn maps_stdio_with_both_timeouts() {
        assert_eq!(
            entry(&server(45_000, stdio(None))),
            Ok(json!({
                "command": "node",
                "startup_timeout_ms": 45_000,
                "operation_timeout_ms": 45_000,
            }))
        );
        let full = UserMcpTransport::Stdio {
            command: "node".to_owned(),
            args: vec!["server.js".to_owned()],
            env: map(&[("TOKEN", "value")]),
            cwd: None,
        };
        assert_eq!(
            entry(&server(45_000, full)),
            Ok(json!({
                "command": "node",
                "args": ["server.js"],
                "env": { "TOKEN": "value" },
                "startup_timeout_ms": 45_000,
                "operation_timeout_ms": 45_000,
            }))
        );
    }

    #[test]
    fn maps_http_with_its_headers() {
        let headers = [("X-Request-Id", "fixture"), ("Authorizationless", "ok")];
        assert_eq!(
            entry(&server(45_000, http("https://example.test/mcp", &headers))),
            Ok(json!({
                "type": "http",
                "url": "https://example.test/mcp",
                "headers": { "X-Request-Id": "fixture", "Authorizationless": "ok" },
                "startup_timeout_ms": 45_000,
                "operation_timeout_ms": 45_000,
            }))
        );
    }

    #[test]
    fn accepts_http_only_on_an_explicit_local_port() {
        for url in [
            "http://localhost:4321/mcp",
            "http://127.0.0.1:8080/mcp",
            "http://[::1]:8080/mcp",
        ] {
            let entry = entry(&server(45_000, http(url, &[]))).expect("local");
            assert_eq!(entry["url"], url);
        }
        for url in [
            "http://localhost/mcp",
            "http://localhost:80/mcp",
            "http://example.com:8080/mcp",
        ] {
            assert_eq!(
                refusal(&server(45_000, http(url, &[]))),
                "Insecure HTTP endpoints are not supported by native setup"
            );
        }
    }

    #[test]
    fn refuses_every_option_fx_cannot_represent() {
        let mut restricted = server(45_000, stdio(None));
        restricted.disabled_tools = vec!["write".to_owned()];
        assert!(refusal(&restricted).starts_with("Tool restrictions"));
        assert!(refusal(&server(4_294_967_296, stdio(None))).starts_with("Timeout is too long"));
        assert!(refusal(&server(1, sse("https://example.test/events"))).starts_with("SSE"));
        assert!(refusal(&server(1, stdio(Some("/fixture")))).starts_with("Working directory"));
        for url in [
            "https://user:pass@example.test/mcp",
            "https://example.test/mcp#fragment",
        ] {
            assert!(refusal(&server(1, http(url, &[]))).starts_with("Credentials or fragments"));
        }
        let cases: [(&[(&str, &str)], &str); 7] = [
            (&[("Authorization", "Bearer x")], "Authorization headers"),
            (&[("authorization", "Bearer x")], "Authorization headers"),
            (&[("Host", "example.test")], "Reserved headers"),
            (&[("Mcp-Param-Tool", "x")], "Reserved headers"),
            (&[("bad header", "x")], "Headers fx cannot send"),
            (&[("X-Test", "line\nbreak")], "Headers fx cannot send"),
            (
                &[("X-Test", "a"), ("x-test", "b")],
                "Headers fx cannot send",
            ),
        ];
        for (headers, message) in cases {
            let refused = refusal(&server(1, http("https://example.test/mcp", headers)));
            assert!(refused.starts_with(message), "{headers:?}: {refused}");
        }
    }

    #[test]
    fn manages_the_native_config_only() {
        let home = tempfile::tempdir().expect("home");
        let variables: &[(&str, &Path)] = &[("USERPROFILE", home.path())];
        assert_eq!(
            test_support::config_path(&NATIVE_MCP, true, None, variables),
            Some(home.path().join(".fx").join("mcp.json"))
        );
        assert_eq!(
            test_support::config_path(&NATIVE_MCP, true, Some("Ubuntu"), variables),
            None
        );
    }
}
