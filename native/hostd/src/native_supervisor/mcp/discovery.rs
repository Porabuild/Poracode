//! Other tools' MCP configuration, read for the import dialog. Nothing is
//! written, and values that look like secrets are left out.

use std::fs;
use std::path::{Path, PathBuf};

use serde_json::{Map, Value, json};
use url::Url;

use super::{DEFAULT_MCP_TIMEOUT_MS, MAX_CONFIG_BYTES, sha256_hex, strip_jsonc};
use crate::native_supervisor::providers::is_project_directory;

/// A directory read from, and the path the dialog shows for it.
pub(super) struct Root {
    path: PathBuf,
    /// The path inside a distribution, when `path` reaches into one.
    linux: Option<String>,
}

impl Root {
    pub(super) fn host(path: PathBuf) -> Self {
        Self { path, linux: None }
    }

    pub(super) fn wsl(path: PathBuf, linux: &str) -> Self {
        Self {
            path,
            linux: Some(linux.to_owned()),
        }
    }

    fn join(&self, segments: &[&str]) -> Self {
        let mut path = self.path.clone();
        path.extend(segments);
        let linux = self.linux.as_deref().map(|base| {
            segments
                .iter()
                .fold(base.trim_end_matches('/').to_owned(), |joined, segment| {
                    format!("{joined}/{segment}")
                })
        });
        Self { path, linux }
    }

    fn label(&self) -> String {
        self.linux
            .clone()
            .unwrap_or_else(|| self.path.to_string_lossy().into_owned())
    }
}

/// Reads an environment variable of the machine the files are on.
type Env<'a> = &'a dyn Fn(&str) -> Option<String>;

#[derive(Clone, Copy)]
enum Format {
    /// JSON with the servers under this key.
    Json(&'static str),
    Toml,
}

struct Source {
    provider_id: &'static str,
    label: &'static str,
    path: &'static [&'static str],
    /// A variable that moves the file, and where it is below that directory.
    moved_by: Option<(&'static str, &'static [&'static str])>,
    format: Format,
}

const fn json_source(
    provider_id: &'static str,
    label: &'static str,
    path: &'static [&'static str],
) -> Source {
    Source {
        provider_id,
        label,
        path,
        moved_by: None,
        format: Format::Json("mcpServers"),
    }
}

/// OpenCode is read between these and the rest, having its own shape.
const USER_SOURCES_FIRST: &[Source] = &[
    json_source("claude", "Claude Code", &[".claude.json"]),
    Source {
        provider_id: "codex",
        label: "Codex CLI",
        path: &[".codex", "config.toml"],
        moved_by: Some(("CODEX_HOME", &["config.toml"])),
        format: Format::Toml,
    },
    Source {
        moved_by: Some(("GEMINI_CLI_HOME", &[".gemini", "settings.json"])),
        ..json_source("gemini", "Gemini CLI", &[".gemini", "settings.json"])
    },
];

const USER_SOURCES: &[Source] = &[
    json_source("cursor", "Cursor", &[".cursor", "mcp.json"]),
    Source {
        moved_by: Some(("COPILOT_HOME", &["mcp-config.json"])),
        ..json_source(
            "copilot",
            "GitHub Copilot",
            &[".copilot", "mcp-config.json"],
        )
    },
    Source {
        provider_id: "grok",
        label: "Grok Build CLI",
        path: &[".grok", "config.toml"],
        moved_by: Some(("GROK_HOME", &["config.toml"])),
        format: Format::Toml,
    },
    json_source(
        "antigravity",
        "Antigravity",
        &[".gemini", "config", "mcp_config.json"],
    ),
    json_source("commandcode", "Command Code", &[".commandcode", "mcp.json"]),
    Source {
        format: Format::Json("context_servers"),
        ..json_source("zed", "Zed", &[".config", "zed", "settings.json"])
    },
];

const WORKSPACE_SOURCES_FIRST: &[Source] = &[
    json_source("shared", ".mcp.json", &[".mcp.json"]),
    Source {
        provider_id: "codex",
        label: "Codex CLI",
        path: &[".codex", "config.toml"],
        moved_by: None,
        format: Format::Toml,
    },
    json_source("gemini", "Gemini CLI", &[".gemini", "settings.json"]),
];

const WORKSPACE_SOURCES: &[Source] = &[
    json_source("cursor", "Cursor", &[".cursor", "mcp.json"]),
    Source {
        format: Format::Json("servers"),
        ..json_source("vscode", "VS Code", &[".vscode", "mcp.json"])
    },
    json_source("copilot", "GitHub Copilot", &[".github", "mcp.json"]),
    Source {
        provider_id: "grok",
        label: "Grok Build CLI",
        path: &[".grok", "config.toml"],
        moved_by: None,
        format: Format::Toml,
    },
    json_source(
        "antigravity",
        "Antigravity",
        &[".agents", "mcp_config.json"],
    ),
];

/// A directory named by an environment variable.
fn named_directory(value: &str, home: &Path) -> PathBuf {
    let path = match value.strip_prefix('~') {
        Some("") => home.to_path_buf(),
        Some(rest) if rest.starts_with(['/', '\\']) => home.join(&rest[1..]),
        _ => PathBuf::from(value),
    };
    std::path::absolute(&path).unwrap_or(path)
}

fn set(env: Env<'_>, name: &str) -> Option<String> {
    env(name)
        .map(|value| value.trim().to_owned())
        .filter(|value| !value.is_empty())
}

fn push_group(
    groups: &mut Vec<Value>,
    provider_id: &str,
    label: &str,
    source_path: &str,
    servers: Vec<Value>,
) {
    if !servers.is_empty() {
        groups.push(make_group(provider_id, label, source_path, servers));
    }
}

fn read_sources(groups: &mut Vec<Value>, sources: &[Source], root: &Root, env: Env<'_>) {
    for source in sources {
        let moved = source.moved_by.and_then(|(name, below)| {
            // A distribution has its own environment, which is not this one.
            let value = set(env, name).filter(|_| root.linux.is_none())?;
            Some(Root::host(named_directory(&value, &root.path)).join(below))
        });
        let file = moved.unwrap_or_else(|| root.join(source.path));
        let Some(text) = read_bounded_text(&file.path) else {
            continue;
        };
        let label = file.label();
        let servers = match source.format {
            Format::Json(key) => parse_json_mcp_servers(source.provider_id, &label, &text, key),
            Format::Toml => parse_toml_mcp_servers(source.provider_id, &label, &text),
        };
        push_group(groups, source.provider_id, source.label, &label, servers);
    }
}

pub(super) fn discover_user_mcp_groups(home: &Root, env: Env<'_>) -> Vec<Value> {
    let mut groups = Vec::new();
    read_sources(&mut groups, USER_SOURCES_FIRST, home, env);
    let native = home.linux.is_none();
    let open_code = if let Some(dir) = set(env, "OPENCODE_CONFIG_DIR").filter(|_| native) {
        Root::host(named_directory(&dir, &home.path))
    } else if let Some(xdg) = set(env, "XDG_CONFIG_HOME").filter(|_| native) {
        Root::host(named_directory(&xdg, &home.path)).join(&["opencode"])
    } else {
        home.join(&[".config", "opencode"])
    };
    collect_opencode_group(&mut groups, &open_code);
    read_sources(&mut groups, USER_SOURCES, home, env);
    groups
}

/// `user_home` is the home of the machine or distribution the project is on.
pub(super) fn discover_workspace_mcp_groups(
    location: &Value,
    project: &Root,
    user_home: Option<&Root>,
) -> Vec<Value> {
    let mut groups = Vec::new();
    let no_env = |_: &str| None;
    read_sources(&mut groups, WORKSPACE_SOURCES_FIRST, project, &no_env);
    collect_opencode_group(&mut groups, project);
    read_sources(&mut groups, WORKSPACE_SOURCES, project, &no_env);

    let wsl = location["kind"] == "wsl";
    let Some((home, cwd)) =
        user_home.zip(location[if wsl { "linuxPath" } else { "path" }].as_str())
    else {
        return groups;
    };
    let claude = home.join(&[".claude.json"]);
    if let Some(text) = read_bounded_text(&claude.path) {
        let label = claude.label();
        let windows = location["kind"] == "windows";
        let servers = parse_claude_project_servers(&label, &text, cwd, windows);
        push_group(&mut groups, "claude", "Claude Code", &label, servers);
    }
    let projects = home.join(&[".commandcode", "projects"]);
    for entry in fs::read_dir(&projects.path).into_iter().flatten().flatten() {
        let Some(name) = entry.file_name().to_str().map(str::to_owned) else {
            continue;
        };
        if !is_project_directory(&name, cwd) {
            continue;
        }
        let file = projects.join(&[&name, "mcp.json"]);
        if let Some(text) = read_bounded_text(&file.path) {
            let label = file.label();
            let servers = parse_json_mcp_servers("commandcode", &label, &text, "mcpServers");
            push_group(&mut groups, "commandcode", "Command Code", &label, servers);
        }
    }
    groups
}

/// Entries the app wrote into OpenCode's configuration are not the user's.
const MANAGED_FILE: &str = ".poracode-managed-mcp.json";

fn app_owned(name: &str) -> bool {
    matches!(
        name.trim().to_ascii_lowercase().as_str(),
        "browser"
            | "crossagents"
            | "chrome"
            | "computer_use"
            | "poracode"
            | "poracode_browser"
            | "poracode_subagent"
            | "poracode_subagents"
            | "poracode_computer_use"
            | "poracode_chrome"
    )
}

fn collect_opencode_group(groups: &mut Vec<Value>, root: &Root) {
    let found = ["opencode.jsonc", "opencode.json"]
        .into_iter()
        .find_map(|name| {
            let file = root.join(&[name]);
            read_bounded_text(&file.path).map(|text| (file, text))
        });
    let Some((file, text)) = found else {
        return;
    };
    let Ok(parsed) = serde_json::from_str::<Value>(&strip_jsonc(&text)) else {
        return;
    };
    let Some(mcp) = parsed["mcp"].as_object() else {
        return;
    };
    let managed: Vec<String> = read_bounded_text(&root.join(&[MANAGED_FILE]).path)
        .and_then(|text| serde_json::from_str::<Vec<Value>>(&strip_jsonc(&text)).ok())
        .into_iter()
        .flatten()
        .filter_map(|name| name.as_str().map(str::to_ascii_lowercase))
        .collect();
    let label = file.label();
    let servers = mcp
        .iter()
        .filter(|(name, _)| !app_owned(name) && !managed.contains(&name.to_ascii_lowercase()))
        .filter_map(|(name, value)| opencode_entry_to_candidate(&label, name, value))
        .collect();
    push_group(groups, "opencode", "OpenCode", &label, servers);
}

/// OpenCode writes a local server's command and arguments as one array.
fn opencode_entry_to_candidate(source_path: &str, name: &str, value: &Value) -> Option<Value> {
    let entry = value.as_object()?;
    let command = string_array(entry.get("command")).filter(|command| {
        command
            .first()
            .is_some_and(|first| !first.trim().is_empty())
    });
    let Some(command) = command else {
        return standard_entry_to_candidate("opencode", source_path, name, value);
    };
    let mut transport = json!({
        "type": "stdio",
        "command": command[0],
        "args": command[1..],
        "env": string_record(entry.get("environment"))?,
    });
    if let Some(cwd) = entry
        .get("cwd")
        .and_then(Value::as_str)
        .filter(|cwd| !cwd.trim().is_empty())
    {
        transport["cwd"] = json!(cwd);
    }
    build_external_candidate("opencode", source_path, name, entry, transport)
}

/// One form for the spellings of a path: separators, `.`, `..` and, on
/// Windows, letter case.
fn comparable_path(path: &str, windows: bool) -> String {
    let path = path.replace('\\', "/");
    let root = &path[..path.len() - path.trim_start_matches('/').len()];
    let mut segments: Vec<&str> = Vec::new();
    for segment in path.split('/') {
        match segment {
            "" | "." => {}
            ".." => {
                segments.pop();
            }
            segment => segments.push(segment),
        }
    }
    let joined = format!("{root}{}", segments.join("/"));
    if windows {
        joined.to_lowercase()
    } else {
        joined
    }
}

fn parse_claude_project_servers(
    source_path: &str,
    text: &str,
    cwd: &str,
    windows: bool,
) -> Vec<Value> {
    let Ok(parsed) = serde_json::from_str::<Value>(&strip_jsonc(text)) else {
        return Vec::new();
    };
    let target = comparable_path(cwd, windows);
    let Some(servers) = parsed["projects"]
        .as_object()
        .and_then(|projects| {
            projects
                .iter()
                .find(|(path, _)| comparable_path(path, windows) == target)
        })
        .and_then(|(_, project)| project["mcpServers"].as_object())
    else {
        return Vec::new();
    };
    servers
        .iter()
        .filter_map(|(name, value)| standard_entry_to_candidate("claude", source_path, name, value))
        .collect()
}

fn parse_json_mcp_servers(
    provider_id: &str,
    source_path: &str,
    text: &str,
    container_key: &str,
) -> Vec<Value> {
    let cleaned = strip_jsonc(text);
    let Ok(parsed) = serde_json::from_str::<Value>(&cleaned) else {
        return Vec::new();
    };
    let Some(container) = parsed.get(container_key).and_then(|v| v.as_object()) else {
        return Vec::new();
    };
    container
        .iter()
        .filter_map(|(name, val)| standard_entry_to_candidate(provider_id, source_path, name, val))
        .collect()
}

fn parse_toml_mcp_servers(provider_id: &str, source_path: &str, text: &str) -> Vec<Value> {
    let Ok(document) = text.parse::<toml_edit::DocumentMut>() else {
        return Vec::new();
    };
    let Value::Object(mut root) = toml_table(document.iter()) else {
        return Vec::new();
    };
    let Some(Value::Object(servers)) = root.remove("mcp_servers") else {
        return Vec::new();
    };
    servers
        .iter()
        .filter_map(|(name, entry)| {
            toml_entry_to_candidate(provider_id, source_path, name, entry.as_object()?)
        })
        .collect()
}

fn toml_table<'a>(entries: impl Iterator<Item = (&'a str, &'a toml_edit::Item)>) -> Value {
    Value::Object(
        entries
            .map(|(key, item)| (key.to_owned(), toml_item(item)))
            .collect(),
    )
}

fn toml_item(item: &toml_edit::Item) -> Value {
    match item {
        toml_edit::Item::None => Value::Null,
        toml_edit::Item::Value(value) => toml_value(value),
        toml_edit::Item::Table(table) => toml_table(table.iter()),
        toml_edit::Item::ArrayOfTables(tables) => Value::Array(
            tables
                .iter()
                .map(|table| toml_table(table.iter()))
                .collect(),
        ),
    }
}

fn toml_value(value: &toml_edit::Value) -> Value {
    use toml_edit::Value as Toml;
    match value {
        Toml::String(text) => json!(text.value()),
        Toml::Integer(number) => json!(number.value()),
        Toml::Float(number) => json!(number.value()),
        Toml::Boolean(flag) => json!(flag.value()),
        Toml::Datetime(time) => json!(time.value().to_string()),
        Toml::Array(items) => Value::Array(items.iter().map(toml_value).collect()),
        Toml::InlineTable(table) => Value::Object(
            table
                .iter()
                .map(|(key, value)| (key.to_owned(), toml_value(value)))
                .collect(),
        ),
    }
}

fn toml_entry_to_candidate(
    provider_id: &str,
    source_path: &str,
    name: &str,
    entry: &Map<String, Value>,
) -> Option<Value> {
    let text = |key: &str| {
        entry
            .get(key)
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty())
    };
    let transport = if let Some(command) = text("command") {
        let mut transport = json!({
            "type": "stdio",
            "command": command,
            "args": string_array(entry.get("args"))?,
            "env": string_record(entry.get("env"))?,
        });
        if let Some(cwd) = text("cwd") {
            transport["cwd"] = json!(cwd);
        }
        transport
    } else {
        let url = text("url")?;
        let headers = entry.get("http_headers").or_else(|| entry.get("headers"));
        json!({ "type": "http", "url": url, "headers": string_record(headers)? })
    };
    build_external_candidate(provider_id, source_path, name, entry, transport)
}

/// Absent is empty; anything but strings leaves the server out.
fn string_array(value: Option<&Value>) -> Option<Vec<&str>> {
    value.map_or(Some(Vec::new()), |value| {
        value.as_array()?.iter().map(Value::as_str).collect()
    })
}

fn string_record(value: Option<&Value>) -> Option<Map<String, Value>> {
    value.map_or(Some(Map::new()), |value| {
        let record = value.as_object()?;
        record
            .values()
            .all(Value::is_string)
            .then(|| record.clone())
    })
}

fn timeout_ms(entry: &Map<String, Value>) -> u64 {
    let positive = |value: Option<&Value>| {
        value
            .and_then(Value::as_f64)
            .filter(|value| value.is_finite() && *value > 0.0)
            .map(|value| value.round().max(1.0) as u64)
    };
    positive(entry.get("timeoutMs").or_else(|| entry.get("timeout")))
        .or_else(|| positive(entry.get("tool_timeout_sec")).map(|s| s.saturating_mul(1_000)))
        .or_else(|| positive(entry.get("startup_timeout_ms")))
        .or_else(|| positive(entry.get("startup_timeout_sec")).map(|s| s.saturating_mul(1_000)))
        .unwrap_or(DEFAULT_MCP_TIMEOUT_MS)
}

fn standard_entry_to_candidate(
    provider_id: &str,
    source_path: &str,
    name: &str,
    value: &Value,
) -> Option<Value> {
    let obj = value.as_object()?;
    let declared_type = obj
        .get("type")
        .or_else(|| obj.get("transport"))
        .and_then(|v| v.as_str());
    if let Some(command) = obj
        .get("command")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        if matches!(
            declared_type,
            Some("http" | "streamable-http" | "sse" | "remote" | "ws" | "websocket")
        ) {
            return None;
        }
        let args = string_array(obj.get("args"))?;
        let env_map = string_record(obj.get("env").or_else(|| obj.get("environment")))?;
        let mut transport = json!({
            "type": "stdio",
            "command": command,
            "args": args,
            "env": env_map,
        });
        if let Some(cwd) = obj
            .get("cwd")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            && let Some(t) = transport.as_object_mut()
        {
            t.insert("cwd".into(), json!(cwd));
        }
        return build_external_candidate(provider_id, source_path, name, obj, transport);
    }

    let url = obj
        .get("httpUrl")
        .or_else(|| obj.get("serverUrl"))
        .or_else(|| obj.get("url"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())?;
    if matches!(declared_type, Some("stdio" | "local" | "ws" | "websocket")) {
        return None;
    }
    let kind = if declared_type == Some("sse")
        || (provider_id == "gemini"
            && declared_type.is_none()
            && obj.get("httpUrl").is_none()
            && obj.get("serverUrl").is_none())
    {
        "sse"
    } else {
        "http"
    };
    let headers = string_record(obj.get("headers"))?;
    let transport = json!({
        "type": kind,
        "url": url,
        "headers": headers,
    });
    build_external_candidate(provider_id, source_path, name, obj, transport)
}

fn build_external_candidate(
    provider_id: &str,
    source_path: &str,
    name: &str,
    entry: &Map<String, Value>,
    transport: Value,
) -> Option<Value> {
    if !is_valid_mcp_name(name) {
        return None;
    }
    let (sanitized_transport, sensitive) = sanitize_transport(&transport);
    let unsupported_reason = if has_tool_restrictions(entry) {
        Some("tool-restrictions")
    } else if has_auth_metadata(entry) {
        Some("authentication")
    } else if entry.get("env_vars").is_some_and(|v| !v.is_null()) || sensitive {
        Some("sensitive-values")
    } else {
        None
    };

    let enabled = entry.get("enabled").and_then(|v| v.as_bool()) != Some(false)
        && entry.get("disabled").and_then(|v| v.as_bool()) != Some(true);
    let timeout_ms = timeout_ms(entry);

    let id_input =
        serde_json::to_string(&json!([provider_id, source_path, name])).unwrap_or_default();
    let digest = sha256_hex(id_input.as_bytes());
    let id = format!("external-{}", &digest[..24]);

    let mut out = Map::new();
    out.insert("id".into(), json!(id));
    out.insert("name".into(), json!(name));
    out.insert("enabled".into(), json!(enabled));
    out.insert("timeoutMs".into(), json!(timeout_ms));
    out.insert("transport".into(), sanitized_transport);
    if let Some(reason) = unsupported_reason {
        out.insert("unsupportedReason".into(), json!(reason));
    }
    Some(Value::Object(out))
}

fn sanitize_transport(transport: &Value) -> (Value, bool) {
    let mut out = transport.clone();
    let mut sensitive = false;
    if transport["type"].as_str() == Some("stdio") {
        if let Some(args) = transport["args"].as_array() {
            let mut clean_args = Vec::new();
            let mut skip_next = false;
            for arg_val in args {
                if skip_next {
                    skip_next = false;
                    continue;
                }
                let Some(arg) = arg_val.as_str() else {
                    continue;
                };
                if is_sensitive_arg(arg) {
                    sensitive = true;
                    if !arg.contains('=') && !(arg.starts_with("-H") && arg.len() > 2) {
                        skip_next = true;
                    }
                    continue;
                }
                clean_args.push(json!(arg));
            }
            if let Some(obj) = out.as_object_mut() {
                obj.insert("args".into(), Value::Array(clean_args));
            }
        }
        if let Some(env_obj) = transport["env"].as_object() {
            let (kept, env_sens) = sanitize_kv_map(env_obj);
            sensitive |= env_sens;
            if let Some(obj) = out.as_object_mut() {
                obj.insert("env".into(), Value::Object(kept));
            }
        }
        return (out, sensitive);
    }

    if let Some(raw_url) = transport["url"].as_str()
        && let Ok(mut parsed) = Url::parse(raw_url)
    {
        if !parsed.username().is_empty() || parsed.password().is_some() {
            sensitive = true;
            let _ = parsed.set_username("");
            let _ = parsed.set_password(None);
        }
        let pairs: Vec<(String, String)> = parsed
            .query_pairs()
            .filter_map(|(k, v)| {
                if is_sensitive_key(&k) {
                    sensitive = true;
                    None
                } else {
                    Some((k.into_owned(), v.into_owned()))
                }
            })
            .collect();
        if sensitive {
            if pairs.is_empty() {
                parsed.set_query(None);
            } else {
                let mut q = parsed.query_pairs_mut();
                q.clear();
                for (k, v) in pairs {
                    q.append_pair(&k, &v);
                }
            }
            if let Some(obj) = out.as_object_mut() {
                obj.insert("url".into(), json!(parsed.to_string()));
            }
        }
    }
    if let Some(headers_obj) = transport["headers"].as_object() {
        let (kept, h_sens) = sanitize_kv_map(headers_obj);
        sensitive |= h_sens;
        if let Some(obj) = out.as_object_mut() {
            obj.insert("headers".into(), Value::Object(kept));
        }
    }
    (out, sensitive)
}

fn sanitize_kv_map(map: &Map<String, Value>) -> (Map<String, Value>, bool) {
    let mut kept = Map::new();
    let mut sensitive = false;
    for (k, v) in map {
        if is_sensitive_key(k) {
            sensitive = true;
        } else {
            kept.insert(k.clone(), v.clone());
        }
    }
    (kept, sensitive)
}

fn is_sensitive_arg(arg: &str) -> bool {
    if arg == "-H" || (arg.starts_with("-H") && arg.len() > 2) {
        return true;
    }
    let lower = arg.to_ascii_lowercase();
    let key = lower.split('=').next().unwrap_or("");
    matches!(
        key,
        "--api-key"
            | "--api_key"
            | "--access-token"
            | "--access_token"
            | "--auth-token"
            | "--auth_token"
            | "--bearer-token"
            | "--bearer_token"
            | "--token"
            | "--client-secret"
            | "--client_secret"
            | "--secret"
            | "--password"
            | "--passwd"
            | "--pwd"
            | "--key"
            | "--header"
            | "--headers"
            | "--http-header"
    )
}

fn is_sensitive_key(key: &str) -> bool {
    let lower = key.to_ascii_lowercase();
    lower.split(['_', '-', '.']).any(|tok| {
        matches!(
            tok,
            "api"
                | "key"
                | "keys"
                | "apikey"
                | "token"
                | "tokens"
                | "secret"
                | "secrets"
                | "password"
                | "passwd"
                | "pwd"
                | "credential"
                | "credentials"
                | "auth"
                | "authorization"
                | "signature"
                | "sig"
                | "cookie"
                | "cookies"
        )
    })
}

fn has_tool_restrictions(entry: &Map<String, Value>) -> bool {
    const KEYS: &[&str] = &[
        "includeTools",
        "excludeTools",
        "enabledTools",
        "disabledTools",
        "include_tools",
        "exclude_tools",
        "enabled_tools",
        "disabled_tools",
        "tools",
    ];
    KEYS.iter()
        .any(|k| entry.get(*k).is_some_and(|v| !v.is_null()))
}

fn has_auth_metadata(entry: &Map<String, Value>) -> bool {
    if entry
        .get("oauth")
        .is_some_and(|v| !v.is_null() && v.as_bool() != Some(false))
    {
        return true;
    }
    if entry
        .get("auth")
        .is_some_and(|v| !v.is_null() && v.as_bool() != Some(false))
    {
        return true;
    }
    const KEYS: &[&str] = &[
        "headersHelper",
        "authProviderType",
        "env_http_headers",
        "bearer_token_env_var",
        "oauth_resource",
        "scopes",
    ];
    KEYS.iter()
        .any(|k| entry.get(*k).is_some_and(|v| !v.is_null()))
}

fn is_valid_mcp_name(name: &str) -> bool {
    let mut chars = name.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    first.is_ascii_alphanumeric()
        && chars.all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '-'))
}

fn make_group(
    provider_id: &str,
    provider_label: &str,
    source_path: &str,
    mut servers: Vec<Value>,
) -> Value {
    servers.sort_by(|a, b| {
        a["name"]
            .as_str()
            .unwrap_or("")
            .cmp(b["name"].as_str().unwrap_or(""))
    });
    json!({
        "providerId": provider_id,
        "providerLabel": provider_label,
        "sourcePath": source_path,
        "servers": servers,
    })
}

fn read_bounded_text(path: &Path) -> Option<String> {
    let meta = fs::metadata(path).ok()?;
    if !meta.is_file() || meta.len() as usize > MAX_CONFIG_BYTES {
        return None;
    }
    fs::read_to_string(path).ok()
}

pub(super) fn project_location_fs_path(loc: &Value) -> Result<PathBuf, String> {
    match loc["kind"].as_str() {
        Some("posix" | "windows") => loc["path"]
            .as_str()
            .map(PathBuf::from)
            .ok_or_else(|| "projectLocation.path is required".to_owned()),
        Some("wsl") => loc["uncPath"]
            .as_str()
            .or_else(|| loc["linuxPath"].as_str())
            .map(PathBuf::from)
            .ok_or_else(|| "projectLocation.uncPath is required".to_owned()),
        _ => Err("Invalid projectLocation".to_owned()),
    }
}

#[cfg(test)]
#[allow(clippy::expect_used)]
mod tests;
