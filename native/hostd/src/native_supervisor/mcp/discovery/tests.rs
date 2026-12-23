use super::*;

#[test]
fn toml_configs_keep_multiline_args_inline_tables_and_escapes() {
    let servers = parse_toml_mcp_servers(
        "codex",
        "config.toml",
        r#"
[mcp_servers.tool]
command = "C:\\tools\\x.exe"
args = [
  "a,b", # a comment
  '--flag',
]
env = { MODE = "x" }
tool_timeout_sec = 90

[mcp_servers.secret]
command = "tool"
env = { API_KEY = "not-imported" }

[mcp_servers.remote]
url = "https://example.test/mcp"
http_headers = { "X-Team" = "docs" }

[mcp_servers.broken]
command = "tool"
args = [1]
"#,
    );
    let server = |name: &str| servers.iter().find(|server| server["name"] == name);
    let tool = server("tool").expect("tool");
    assert_eq!(tool["transport"]["command"], r"C:\tools\x.exe");
    assert_eq!(tool["transport"]["args"], json!(["a,b", "--flag"]));
    assert_eq!(tool["transport"]["env"], json!({"MODE": "x"}));
    assert_eq!(tool["timeoutMs"], 90_000);
    let secret = server("secret").expect("secret");
    assert_eq!(secret["unsupportedReason"], "sensitive-values");
    assert_eq!(secret["transport"]["env"], json!({}));
    let remote = server("remote").expect("remote");
    assert_eq!(remote["transport"]["headers"], json!({"X-Team": "docs"}));
    assert!(server("broken").is_none());
}
