//! Title and description for a link shown in a chat: the page itself, then the
//! user's Jira CLI, then a lookup tool on one of their MCP servers.

use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read, Write};
use std::process::{Child, ChildStdin, Stdio};
use std::sync::mpsc;
use std::time::{Duration, Instant};

use regex::Regex;
use serde_json::{Value, json};
use url::Url;

use super::NativeSupervisor;
use super::user_mcp::{UserMcpServer, UserMcpTransport};

const TIMEOUT: Duration = Duration::from_secs(5);
const MAX_CLI_OUTPUT_BYTES: usize = 256 * 1024;
const MAX_MCP_LINE_BYTES: u64 = 4 * 1024 * 1024;
const GENERIC_TOOL_NAMES: [&str; 6] = [
    "link_metadata",
    "get_link_metadata",
    "resolve_link_metadata",
    "url_metadata",
    "get_url_metadata",
    "fetch_url_metadata",
];
const JIRA_TOOL_NAMES: [&str; 6] = [
    "jiragetissue",
    "getissue",
    "getjiraissue",
    "jiraissue",
    "getissuebykey",
    "jiragetissuebykey",
];

#[derive(Debug, Default, PartialEq)]
struct LinkMetadata {
    title: Option<String>,
    description: Option<String>,
}

impl LinkMetadata {
    /// A title as short as a product name says nothing about the page, so the
    /// next source is asked.
    fn is_useful(&self) -> bool {
        self.title
            .as_deref()
            .is_some_and(|title| title.trim().encode_utf16().count() >= 5)
            || self.description.is_some()
    }
}

impl NativeSupervisor {
    pub(super) fn resolve_link_metadata(&self, payload: &Value) -> Result<Value, String> {
        let url = payload["url"].as_str().ok_or("url is required")?;
        let found = resolve(url, || self.link_metadata_servers());
        Ok(json!({ "title": found.title, "description": found.description }))
    }

    /// The saved and plugin MCP servers, each behind the launch relay so that
    /// one stdio client reaches every transport.
    fn link_metadata_servers(&self) -> Vec<UserMcpServer> {
        let Ok(relay) = super::mcp::launch_relay_path() else {
            return Vec::new();
        };
        let settings = self.mcp.shared_settings();
        let mut servers: Vec<UserMcpServer> = settings["mcpServers"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(super::user_mcp::parse_saved)
            .collect();
        super::user_mcp::open_secrets(self.mcp.secrets(), &mut servers);
        let kind = if cfg!(windows) { "windows" } else { "posix" };
        let platform = match std::env::consts::OS {
            "windows" => "win32",
            "macos" => "darwin",
            os => os,
        };
        let contributions =
            self.skills_plugins
                .mcp_contributions(None, &settings, &json!({}), platform, kind);
        let plugin_data = self.mcp.base_dir().join("plugin-data");
        if let Err(error) =
            super::plugin_mcp::resolve(&contributions, &plugin_data, kind, &mut servers)
        {
            eprintln!("[hostd] plugin MCP servers were not asked about a link: {error}");
        }
        for server in &mut servers {
            super::user_mcp::wrap_filter(server, &relay);
        }
        servers
    }
}

/// `servers` must all be stdio; it is called only when nothing else answered.
fn resolve(url: &str, servers: impl FnOnce() -> Vec<UserMcpServer>) -> LinkMetadata {
    let Ok(parsed) = Url::parse(url) else {
        return LinkMetadata::default();
    };
    if !matches!(parsed.scheme(), "http" | "https") {
        return LinkMetadata::default();
    }
    if let Ok(html) = crate::managed_supervisor::link_preview::fetch_blocking(url) {
        let (title, description) = parse_link_metadata(&html);
        let page = LinkMetadata { title, description };
        if page.is_useful() {
            return page;
        }
    }
    let issue = jira_issue_key(&parsed);
    if let Some(found) = issue.and_then(|key| read_jira(&parsed, key))
        && found.is_useful()
    {
        return found;
    }
    servers()
        .iter()
        .filter_map(|server| ask_mcp_server(server, url, issue))
        .find(LinkMetadata::is_useful)
        .unwrap_or_default()
}

fn jira_issue_key(url: &Url) -> Option<&str> {
    if !url.host_str()?.ends_with(".atlassian.net") {
        return None;
    }
    let key = url.path().strip_prefix("/browse/")?;
    let (project, number) = key.split_once('-')?;
    let mut project = project.bytes();
    let valid = project.next().is_some_and(|b| b.is_ascii_alphabetic())
        && project.len() > 0
        && project.all(|b| b.is_ascii_alphanumeric())
        && !number.is_empty()
        && number.bytes().all(|b| b.is_ascii_digit());
    valid.then_some(key)
}

fn read_jira(url: &Url, key: &str) -> Option<LinkMetadata> {
    let binary = super::binary_exec::resolve_binary("jira")?;
    // A `.cmd` shim would put the arguments through a shell.
    if cfg!(windows)
        && !binary
            .extension()
            .is_some_and(|extension| extension.eq_ignore_ascii_case("exe"))
    {
        return None;
    }
    let mut command = super::binary_exec::hidden_command(binary);
    command.args(["issue", "view", key, "--plain"]);
    let output =
        super::binary_exec::run_command_with_output_limit(command, TIMEOUT, MAX_CLI_OUTPUT_BYTES)
            .ok()
            .filter(|output| output.status.success())?;
    parse_jira_output(&String::from_utf8_lossy(&output.stdout), url)
}

fn parse_jira_output(output: &str, url: &Url) -> Option<LinkMetadata> {
    let text = super::detection::capabilities::strip_ansi(output);
    let capture = |pattern: &str| Some(Regex::new(pattern).ok()?.captures(&text)?.get(1)?.as_str());
    // The CLI may be configured for another site than the link names.
    let canonical = Url::parse(capture(r"View this issue on Jira:\s*(https://\S+)")?).ok()?;
    if canonical.host_str() != url.host_str()
        || canonical.port_or_known_default() != url.port_or_known_default()
    {
        return None;
    }
    Some(LinkMetadata {
        title: capture(r"(?m)^\s*#\s+(.+)$").and_then(|title| clean_metadata_text(title, 240)),
        description: capture(
            r"-+\s*Description\s*-+\s*\n([\s\S]*?)(?:\n\s*-+\s*(?:Linked Issues|Sources)\s*-+|$)",
        )
        .and_then(|description| clean_metadata_text(description, 600)),
    })
}

fn ask_mcp_server(server: &UserMcpServer, url: &str, issue: Option<&str>) -> Option<LinkMetadata> {
    let deadline = Instant::now() + TIMEOUT;
    let mut client = McpClient::start(&server.transport)?;
    client.request(
        "initialize",
        json!({
            "protocolVersion": "2025-06-18",
            "capabilities": {},
            "clientInfo": { "name": "poracode-link-metadata", "version": "1.0.0" },
        }),
        deadline,
    )?;
    client.send(&json!({ "jsonrpc": "2.0", "method": "notifications/initialized" }))?;
    let listed = client.request("tools/list", json!({}), deadline)?;
    let tool = select_tool(listed["tools"].as_array()?, server, issue)?;
    let arguments = tool_arguments(tool, url, issue)?;
    let result = client.request(
        "tools/call",
        json!({ "name": tool["name"], "arguments": arguments }),
        Instant::now() + TIMEOUT,
    )?;
    (result["isError"] != true).then(|| parse_mcp_result(&result))
}

fn select_tool<'a>(
    tools: &'a [Value],
    server: &UserMcpServer,
    issue: Option<&str>,
) -> Option<&'a Value> {
    let owner = format!("{} {}", server.id, server.name).to_ascii_lowercase();
    let jira = issue.is_some() && (owner.contains("jira") || owner.contains("atlassian"));
    tools.iter().find(|tool| {
        let Some(name) = tool["name"].as_str() else {
            return false;
        };
        if tool["annotations"]["readOnlyHint"] == false {
            return false;
        }
        let normalized: String = name
            .chars()
            .filter(char::is_ascii_alphanumeric)
            .collect::<String>()
            .to_ascii_lowercase();
        GENERIC_TOOL_NAMES.contains(&name)
            || (jira && JIRA_TOOL_NAMES.contains(&normalized.as_str()))
    })
}

fn tool_arguments(tool: &Value, url: &str, issue: Option<&str>) -> Option<Value> {
    if GENERIC_TOOL_NAMES.contains(&tool["name"].as_str()?) {
        return Some(json!({ "url": url }));
    }
    let key = issue?;
    let properties = tool["inputSchema"]["properties"]
        .as_object()
        .filter(|properties| !properties.is_empty());
    let name = match properties {
        None => "issueKey",
        Some(properties) => ["issueKey", "issue_key", "issueId", "issue_id", "key", "id"]
            .into_iter()
            .find(|name| properties.contains_key(*name))?,
    };
    Some(json!({ name: key }))
}

fn parse_mcp_result(result: &Value) -> LinkMetadata {
    let from_record = |record: &Value| {
        let fields = record
            .get("fields")
            .filter(|fields| fields.is_object() || fields.is_array())
            .unwrap_or(record);
        let text = |names: &[&str], max| {
            names
                .iter()
                .find_map(|name| fields.get(name).filter(|value| !value.is_null()))
                .and_then(Value::as_str)
                .and_then(|value| collapse_text(value, max))
        };
        LinkMetadata {
            title: text(&["title", "summary", "name"], 240),
            description: text(&["description", "body"], 600),
        }
    };
    let structured = &result["structuredContent"];
    if structured.is_object() || structured.is_array() {
        return from_record(structured);
    }
    for entry in result["content"].as_array().into_iter().flatten() {
        let Some(text) = entry["text"]
            .as_str()
            .filter(|text| !text.trim().is_empty())
        else {
            continue;
        };
        match serde_json::from_str::<Value>(text) {
            Ok(parsed) if parsed.is_object() || parsed.is_array() => return from_record(&parsed),
            Ok(_) => {}
            Err(_) => {
                return LinkMetadata {
                    title: collapse_text(text, 240),
                    description: None,
                };
            }
        }
    }
    LinkMetadata::default()
}

/// A short-lived MCP client over a server's stdin and stdout.
struct McpClient {
    child: Child,
    stdin: Option<ChildStdin>,
    messages: mpsc::Receiver<Value>,
    last_id: u64,
}

impl McpClient {
    fn start(transport: &UserMcpTransport) -> Option<Self> {
        let UserMcpTransport::Stdio {
            command,
            args,
            env,
            cwd,
        } = transport
        else {
            return None;
        };
        let mut process = super::binary_exec::hidden_command(command);
        process
            .args(args)
            .envs(env)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        if let Some(cwd) = cwd {
            process.current_dir(cwd);
        }
        #[cfg(unix)]
        std::os::unix::process::CommandExt::process_group(&mut process, 0);
        let mut child = process.spawn().ok()?;
        let stdin = child.stdin.take();
        let (sender, messages) = mpsc::sync_channel(16);
        if let Some(stdout) = child.stdout.take() {
            std::thread::spawn(move || {
                let mut reader = BufReader::new(stdout);
                let mut line = Vec::new();
                while (&mut reader)
                    .take(MAX_MCP_LINE_BYTES)
                    .read_until(b'\n', &mut line)
                    .is_ok_and(|read| read > 0)
                    && line.ends_with(b"\n")
                {
                    if let Ok(message) = serde_json::from_slice(&line)
                        && sender.send(message).is_err()
                    {
                        break;
                    }
                    line.clear();
                }
            });
        }
        Some(Self {
            child,
            stdin,
            messages,
            last_id: 0,
        })
    }

    fn send(&mut self, message: &Value) -> Option<()> {
        let stdin = self.stdin.as_mut()?;
        writeln!(stdin, "{message}").ok()?;
        stdin.flush().ok()
    }

    fn request(&mut self, method: &str, params: Value, deadline: Instant) -> Option<Value> {
        self.last_id += 1;
        let id = self.last_id;
        self.send(&json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params }))?;
        loop {
            let left = deadline.saturating_duration_since(Instant::now());
            let mut message = self.messages.recv_timeout(left).ok()?;
            if message["id"] == id && message.get("method").is_none() {
                return message.get_mut("result").map(Value::take);
            }
        }
    }
}

impl Drop for McpClient {
    fn drop(&mut self) {
        // End of input lets the relay stop the server it started.
        drop(self.stdin.take());
        let _ = super::binary_exec::wait_child_with_timeout(
            &mut self.child,
            Duration::from_secs(1),
            true,
        );
    }
}

fn collapse_text(raw: &str, max_len: usize) -> Option<String> {
    let collapsed = raw.split_whitespace().collect::<Vec<_>>().join(" ");
    if collapsed.is_empty() {
        return None;
    }
    if collapsed.chars().count() <= max_len {
        return Some(collapsed);
    }
    let truncated: String = collapsed.chars().take(max_len.saturating_sub(1)).collect();
    Some(format!("{}…", truncated.trim_end()))
}

/// Extract `og:title` / `<title>` and `og:description` / `description` from HTML.
fn parse_link_metadata(html: &str) -> (Option<String>, Option<String>) {
    let meta = read_meta_tags(html);
    let raw_title = meta
        .get("og:title")
        .map(String::as_str)
        .or_else(|| extract_title_tag(html));
    let raw_desc = meta
        .get("og:description")
        .or_else(|| meta.get("description"))
        .map(String::as_str);
    (
        raw_title.and_then(|s| clean_metadata_text(s, 240)),
        raw_desc.and_then(|s| clean_metadata_text(s, 600)),
    )
}

fn extract_title_tag(html: &str) -> Option<&str> {
    let lower = html.to_ascii_lowercase();
    let start = lower.find("<title")?;
    let after_open = html[start..].find('>')? + start + 1;
    let close_rel = lower[after_open..].find("</title>")?;
    Some(&html[after_open..after_open + close_rel])
}

fn read_meta_tags(html: &str) -> HashMap<String, String> {
    let mut out = HashMap::new();
    let lower = html.to_ascii_lowercase();
    let mut cursor = 0usize;
    while let Some(rel) = lower[cursor..].find("<meta") {
        let start = cursor + rel;
        let Some(end_rel) = html[start..].find('>') else {
            break;
        };
        let tag = &html[start..=start + end_rel];
        cursor = start + end_rel + 1;
        let attrs = parse_html_attributes(tag);
        let key = attrs
            .get("property")
            .or_else(|| attrs.get("name"))
            .map(|k| k.to_ascii_lowercase());
        if let (Some(k), Some(content)) = (key, attrs.get("content"))
            && !k.is_empty()
            && !content.is_empty()
        {
            out.entry(k).or_insert_with(|| content.clone());
        }
    }
    out
}

fn parse_html_attributes(tag: &str) -> HashMap<String, String> {
    let mut attrs = HashMap::new();
    let bytes = tag.as_bytes();
    let mut i = 5usize.min(bytes.len()); // skip "<meta"
    while i < bytes.len() {
        while i < bytes.len() && (bytes[i].is_ascii_whitespace() || bytes[i] == b'/') {
            i += 1;
        }
        let name_start = i;
        while i < bytes.len()
            && (bytes[i].is_ascii_alphanumeric() || bytes[i] == b'-' || bytes[i] == b':')
        {
            i += 1;
        }
        if i == name_start {
            i += 1;
            continue;
        }
        let name = tag[name_start..i].to_ascii_lowercase();
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= bytes.len() || bytes[i] != b'=' {
            continue;
        }
        i += 1;
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= bytes.len() {
            break;
        }
        let val = if bytes[i] == b'"' || bytes[i] == b'\'' {
            let quote = bytes[i];
            i += 1;
            let start = i;
            while i < bytes.len() && bytes[i] != quote {
                i += 1;
            }
            let s = &tag[start..i];
            if i < bytes.len() {
                i += 1;
            }
            s
        } else {
            let start = i;
            while i < bytes.len() && !bytes[i].is_ascii_whitespace() && bytes[i] != b'>' {
                i += 1;
            }
            &tag[start..i]
        };
        attrs.insert(name, val.to_owned());
    }
    attrs
}

fn clean_metadata_text(raw: &str, max_len: usize) -> Option<String> {
    collapse_text(&decode_html_entities(raw), max_len)
}

fn decode_html_entities(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    while let Some(amp) = rest.find('&') {
        out.push_str(&rest[..amp]);
        let after = &rest[amp + 1..];
        if let Some(semi) = after.find(';')
            && semi > 0
            && semi <= 12
        {
            let entity = &after[..semi];
            let replacement = match entity.to_ascii_lowercase().as_str() {
                "amp" => Some("&".to_owned()),
                "apos" | "#39" => Some("'".to_owned()),
                "gt" => Some(">".to_owned()),
                "lt" => Some("<".to_owned()),
                "quot" => Some("\"".to_owned()),
                "nbsp" => Some(" ".to_owned()),
                "hellip" => Some("…".to_owned()),
                "mdash" => Some("—".to_owned()),
                "ndash" => Some("–".to_owned()),
                code if code.starts_with("#x") => u32::from_str_radix(&code[2..], 16)
                    .ok()
                    .and_then(char::from_u32)
                    .map(|c| c.to_string()),
                code if code.starts_with('#') => code[1..]
                    .parse::<u32>()
                    .ok()
                    .and_then(char::from_u32)
                    .map(|c| c.to_string()),
                _ => None,
            };
            if let Some(rep) = replacement {
                out.push_str(&rep);
                rest = &after[semi + 1..];
                continue;
            }
        }
        out.push('&');
        rest = after;
    }
    out.push_str(rest);
    out
}

#[cfg(test)]
#[allow(clippy::expect_used)]
mod tests;
