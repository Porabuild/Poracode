use std::collections::BTreeMap;

use super::super::user_mcp::UserMcpTransport;
use super::*;

/// Answers as an MCP server whose one reading tool returns `answer`.
fn server(name: &str, tool: &str, answer: &str) -> UserMcpServer {
    let script = r#"
const [tool, answer] = process.argv.slice(1);
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  const results = {
    initialize: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fake" } },
    "tools/list": { tools: [
      { name: "link_metadata", annotations: { readOnlyHint: false }, inputSchema: {} },
      { name: tool, inputSchema: { properties: { issue_key: {} } } },
    ] },
  };
  const result = results[method] ?? { content: [{ type: "text", text:
    params.name === tool ? answer.replace("$ARGS", Object.values(params.arguments)[0]) : "wrong tool" }] };
  console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
});
"#;
    UserMcpServer {
        id: name.to_owned(),
        name: name.to_owned(),
        timeout_ms: 30_000,
        disabled_tools: Vec::new(),
        approval_mode: None,
        transport: UserMcpTransport::Stdio {
            command: "node".to_owned(),
            args: ["-e", script, "--", tool, answer].map(str::to_owned).into(),
            env: BTreeMap::new(),
            cwd: None,
        },
    }
}

fn found(title: &str, description: Option<&str>) -> LinkMetadata {
    LinkMetadata {
        title: Some(title.to_owned()),
        description: description.map(str::to_owned),
    }
}

#[test]
fn a_page_that_says_nothing_is_looked_up_on_the_mcp_servers() {
    // Only public https pages are fetched, so the page itself answers nothing.
    let metadata = resolve("http://example.test/docs", || {
        vec![
            server("first", "get_link_metadata", r#"{"title":"Docs"}"#),
            server(
                "second",
                "url_metadata",
                r#"{"title":"Guide to $ARGS","body":"Two\n  lines"}"#,
            ),
        ]
    });
    assert_eq!(
        metadata,
        found("Guide to http://example.test/docs", Some("Two lines"))
    );
}

#[test]
fn a_jira_server_is_asked_for_the_issue_in_the_link() {
    let jira = server(
        "Atlassian",
        "jira_get_issue",
        r#"{"fields":{"summary":"Summary of $ARGS"}}"#,
    );
    let url = "https://acme.atlassian.net/browse/SIT-2296";
    let parsed = Url::parse(url).expect("url");
    assert_eq!(
        ask_mcp_server(&jira, url, jira_issue_key(&parsed)),
        Some(found("Summary of SIT-2296", None))
    );
    // Without an issue in the link there is nothing to ask it.
    assert_eq!(ask_mcp_server(&jira, "https://example.test", None), None);
}

#[test]
fn only_an_atlassian_issue_page_names_an_issue() {
    for (url, key) in [
        (
            "https://Acme.atlassian.net/browse/SIT-2296?x=1",
            Some("SIT-2296"),
        ),
        ("https://acme.atlassian.net/browse/S-1", None),
        ("https://acme.atlassian.net/browse/SIT-1/x", None),
        ("https://acme.atlassian.net.example.test/browse/SIT-1", None),
        ("https://example.test/browse/SIT-1", None),
    ] {
        let parsed = Url::parse(url).expect("url");
        assert_eq!(jira_issue_key(&parsed), key, "{url}");
    }
}

#[test]
fn jira_cli_output_is_read_only_for_the_linked_site() {
    let output = "\n  # [M9] Alert when an article stays pending\r\n  \u{1b}[1m------ Description ------\u{1b}[0m\n  ## Context\n  Two articles stayed pending.\n  ------ Linked Issues ------\n  View this issue on Jira: https://acme.atlassian.net/browse/SIT-2296\n";
    let linked = Url::parse("https://acme.atlassian.net/browse/SIT-2296").expect("url");
    assert_eq!(
        parse_jira_output(output, &linked),
        Some(found(
            "[M9] Alert when an article stays pending",
            Some("## Context Two articles stayed pending.")
        ))
    );
    let other = Url::parse("https://other.atlassian.net/browse/SIT-2296").expect("url");
    assert_eq!(parse_jira_output(output, &other), None);
}

#[test]
fn link_metadata_parser_extracts_og_and_title_tags() {
    let html = r#"<html><head><title>Fallback &amp; Title</title><meta property="og:title" content="OG &mdash; Title"><meta name="description" content="Desc &#39;here&#39;"></head></html>"#;
    let (title, desc) = parse_link_metadata(html);
    assert_eq!(title.as_deref(), Some("OG — Title"));
    assert_eq!(desc.as_deref(), Some("Desc 'here'"));
}

#[test]
fn only_github_pull_request_descriptions_are_unescaped_twice() {
    let html = r#"<meta property="og:description" content="Summary

The &amp;quot;Changes&amp;quot; group">"#;
    let (_, once) = parse_link_metadata(html);
    let once = once.expect("description");
    assert_eq!(once, "Summary The &quot;Changes&quot; group");
    assert_eq!(
        clean_metadata_text(&once, 600).as_deref(),
        Some("Summary The \"Changes\" group")
    );
    for (url, twice) in [
        ("https://github.com/o/r/pull/1", true),
        ("https://github.com/o/r/pull/1/files", true),
        ("https://github.com/o/r/issues/1", false),
        ("https://github.com/o/r", false),
        ("https://example.test/o/r/pull/1", false),
    ] {
        assert_eq!(
            is_github_pull_request(&Url::parse(url).expect("url")),
            twice,
            "{url}"
        );
    }
}
