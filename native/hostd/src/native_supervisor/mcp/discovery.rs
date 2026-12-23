//! Other tools' MCP configuration, read for the import dialog. Nothing is
//! written, and values that look like secrets are left out.

use std::collections::BTreeMap;
use std::env;
use std::fs;
use std::path::{Path, PathBuf};

use serde_json::{Map, Value, json};
use url::Url;

use super::{DEFAULT_MCP_TIMEOUT_MS, MAX_CONFIG_BYTES, sha256_hex, strip_jsonc};

// ── External MCP Config Discovery ──────────────────────────────────────────

struct JsonDiscoverySource {
    provider_id: &'static str,
    provider_label: &'static str,
    rel_segments: &'static [&'static str],
    container_key: &'static str,
    env_override: Option<&'static str>,
}

const USER_JSON_SOURCES: &[JsonDiscoverySource] = &[
    JsonDiscoverySource {
        provider_id: "claude",
        provider_label: "Claude Code",
        rel_segments: &[".claude.json"],
        container_key: "mcpServers",
        env_override: None,
    },
    JsonDiscoverySource {
        provider_id: "gemini",
        provider_label: "Gemini CLI",
        rel_segments: &[".gemini", "settings.json"],
        container_key: "mcpServers",
        env_override: Some("GEMINI_CLI_HOME"),
    },
    JsonDiscoverySource {
        provider_id: "cursor",
        provider_label: "Cursor",
        rel_segments: &[".cursor", "mcp.json"],
        container_key: "mcpServers",
        env_override: None,
    },
    JsonDiscoverySource {
        provider_id: "copilot",
        provider_label: "GitHub Copilot",
        rel_segments: &[".copilot", "mcp-config.json"],
        container_key: "mcpServers",
        env_override: Some("COPILOT_HOME"),
    },
    JsonDiscoverySource {
        provider_id: "antigravity",
        provider_label: "Antigravity",
        rel_segments: &[".gemini", "config", "mcp_config.json"],
        container_key: "mcpServers",
        env_override: None,
    },
    JsonDiscoverySource {
        provider_id: "commandcode",
        provider_label: "Command Code",
        rel_segments: &[".commandcode", "mcp.json"],
        container_key: "mcpServers",
        env_override: None,
    },
    JsonDiscoverySource {
        provider_id: "zed",
        provider_label: "Zed",
        rel_segments: &[".config", "zed", "settings.json"],
        container_key: "context_servers",
        env_override: None,
    },
];

const WORKSPACE_JSON_SOURCES: &[JsonDiscoverySource] = &[
    JsonDiscoverySource {
        provider_id: "shared",
        provider_label: ".mcp.json",
        rel_segments: &[".mcp.json"],
        container_key: "mcpServers",
        env_override: None,
    },
    JsonDiscoverySource {
        provider_id: "gemini",
        provider_label: "Gemini CLI",
        rel_segments: &[".gemini", "settings.json"],
        container_key: "mcpServers",
        env_override: None,
    },
    JsonDiscoverySource {
        provider_id: "cursor",
        provider_label: "Cursor",
        rel_segments: &[".cursor", "mcp.json"],
        container_key: "mcpServers",
        env_override: None,
    },
    JsonDiscoverySource {
        provider_id: "vscode",
        provider_label: "VS Code",
        rel_segments: &[".vscode", "mcp.json"],
        container_key: "servers",
        env_override: None,
    },
    JsonDiscoverySource {
        provider_id: "copilot",
        provider_label: "GitHub Copilot",
        rel_segments: &[".github", "mcp.json"],
        container_key: "mcpServers",
        env_override: None,
    },
    JsonDiscoverySource {
        provider_id: "antigravity",
        provider_label: "Antigravity",
        rel_segments: &[".agents", "mcp_config.json"],
        container_key: "mcpServers",
        env_override: None,
    },
];

pub(super) fn discover_user_mcp_groups(home: &Path, display_home: Option<&str>) -> Vec<Value> {
    let mut groups = Vec::new();
    for src in USER_JSON_SOURCES {
        let mut fs_path = if let Some(env_name) = src.env_override
            && display_home.is_none()
            && let Ok(val) = env::var(env_name)
            && !val.trim().is_empty()
        {
            PathBuf::from(val)
        } else {
            home.to_path_buf()
        };
        if src.env_override.is_some()
            && display_home.is_none()
            && env::var(src.env_override.unwrap_or("")).is_ok_and(|v| !v.trim().is_empty())
        {
            if let Some(last) = src.rel_segments.last() {
                fs_path.push(last);
            }
        } else {
            for seg in src.rel_segments {
                fs_path.push(seg);
            }
        }
        let display_path = format_display_path(home, display_home, &fs_path);
        if let Some(text) = read_bounded_text(&fs_path) {
            let servers =
                parse_json_mcp_servers(src.provider_id, &display_path, &text, src.container_key);
            if !servers.is_empty() {
                groups.push(make_group(
                    src.provider_id,
                    src.provider_label,
                    &display_path,
                    servers,
                ));
            }
        }
    }

    // TOML configs: Codex CLI & Grok CLI
    let codex_path = if display_home.is_none()
        && let Ok(v) = env::var("CODEX_HOME")
        && !v.trim().is_empty()
    {
        PathBuf::from(v).join("config.toml")
    } else {
        home.join(".codex").join("config.toml")
    };
    let codex_display = format_display_path(home, display_home, &codex_path);
    if let Some(text) = read_bounded_text(&codex_path) {
        let servers = parse_toml_mcp_servers("codex", &codex_display, &text);
        if !servers.is_empty() {
            groups.push(make_group("codex", "Codex CLI", &codex_display, servers));
        }
    }

    let grok_path = if display_home.is_none()
        && let Ok(v) = env::var("GROK_HOME")
        && !v.trim().is_empty()
    {
        PathBuf::from(v).join("config.toml")
    } else {
        home.join(".grok").join("config.toml")
    };
    let grok_display = format_display_path(home, display_home, &grok_path);
    if let Some(text) = read_bounded_text(&grok_path) {
        let servers = parse_toml_mcp_servers("grok", &grok_display, &text);
        if !servers.is_empty() {
            groups.push(make_group("grok", "Grok Build CLI", &grok_display, servers));
        }
    }

    // OpenCode user config
    let opencode_root = home.join(".config").join("opencode");
    collect_opencode_group(&mut groups, &opencode_root, home, display_home);

    groups
}

pub(super) fn discover_workspace_mcp_groups(
    project_root: &Path,
    user_home: Option<&Path>,
) -> Vec<Value> {
    let mut groups = Vec::new();
    for src in WORKSPACE_JSON_SOURCES {
        let mut fs_path = project_root.to_path_buf();
        for seg in src.rel_segments {
            fs_path.push(seg);
        }
        let display_path = fs_path.to_string_lossy().into_owned();
        if let Some(text) = read_bounded_text(&fs_path) {
            let servers =
                parse_json_mcp_servers(src.provider_id, &display_path, &text, src.container_key);
            if !servers.is_empty() {
                groups.push(make_group(
                    src.provider_id,
                    src.provider_label,
                    &display_path,
                    servers,
                ));
            }
        }
    }

    let codex_path = project_root.join(".codex").join("config.toml");
    if let Some(text) = read_bounded_text(&codex_path) {
        let display = codex_path.to_string_lossy().into_owned();
        let servers = parse_toml_mcp_servers("codex", &display, &text);
        if !servers.is_empty() {
            groups.push(make_group("codex", "Codex CLI", &display, servers));
        }
    }

    let grok_path = project_root.join(".grok").join("config.toml");
    if let Some(text) = read_bounded_text(&grok_path) {
        let display = grok_path.to_string_lossy().into_owned();
        let servers = parse_toml_mcp_servers("grok", &display, &text);
        if !servers.is_empty() {
            groups.push(make_group("grok", "Grok Build CLI", &display, servers));
        }
    }

    collect_opencode_group(&mut groups, project_root, project_root, None);

    if let Some(home) = user_home {
        let claude_path = home.join(".claude.json");
        if let Some(text) = read_bounded_text(&claude_path) {
            let display = claude_path.to_string_lossy().into_owned();
            let servers = parse_claude_project_servers(&display, &text, project_root);
            if !servers.is_empty() {
                groups.push(make_group("claude", "Claude Code", &display, servers));
            }
        }
    }

    groups
}

fn collect_opencode_group(
    groups: &mut Vec<Value>,
    root: &Path,
    base_home: &Path,
    display_home: Option<&str>,
) {
    let jsonc = root.join("opencode.jsonc");
    let json_p = root.join("opencode.json");
    let (chosen, text) = if let Some(t) = read_bounded_text(&jsonc) {
        (jsonc, t)
    } else if let Some(t) = read_bounded_text(&json_p) {
        (json_p, t)
    } else {
        return;
    };
    let display = format_display_path(base_home, display_home, &chosen);
    let cleaned = strip_jsonc(&text);
    let Ok(parsed) = serde_json::from_str::<Value>(&cleaned) else {
        return;
    };
    let Some(mcp) = parsed["mcp"].as_object() else {
        return;
    };
    let mut servers = Vec::new();
    for (name, val) in mcp {
        if let Some(obj) = val.as_object() {
            if let Some(cmd_arr) = obj.get("command").and_then(|c| c.as_array())
                && let Some(first) = cmd_arr
                    .first()
                    .and_then(|s| s.as_str())
                    .filter(|s| !s.trim().is_empty())
            {
                let args: Vec<String> = cmd_arr
                    .iter()
                    .skip(1)
                    .filter_map(|v| v.as_str().map(str::to_owned))
                    .collect();
                let env_map = string_map_from_value(obj.get("environment"));
                let transport = json!({
                    "type": "stdio",
                    "command": first,
                    "args": args,
                    "env": env_map,
                });
                if let Some(cand) =
                    build_external_candidate("opencode", &display, name, obj, transport)
                {
                    servers.push(cand);
                }
            } else if let Some(cand) = standard_entry_to_candidate("opencode", &display, name, val)
            {
                servers.push(cand);
            }
        }
    }
    if !servers.is_empty() {
        groups.push(make_group("opencode", "OpenCode", &display, servers));
    }
}

fn parse_claude_project_servers(source_path: &str, text: &str, project_root: &Path) -> Vec<Value> {
    let cleaned = strip_jsonc(text);
    let Ok(parsed) = serde_json::from_str::<Value>(&cleaned) else {
        return Vec::new();
    };
    let Some(projects) = parsed["projects"].as_object() else {
        return Vec::new();
    };
    let target_norm = project_root
        .to_string_lossy()
        .trim_end_matches(['/', '\\'])
        .to_owned();
    let Some((_, proj_val)) = projects
        .iter()
        .find(|(k, _)| k.trim_end_matches(['/', '\\']) == target_norm)
    else {
        return Vec::new();
    };
    let Some(servers_obj) = proj_val["mcpServers"].as_object() else {
        return Vec::new();
    };
    servers_obj
        .iter()
        .filter_map(|(name, val)| standard_entry_to_candidate("claude", source_path, name, val))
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
    let tables = parse_toml_mcp_tables(text);
    tables
        .into_iter()
        .filter_map(|(name, entry)| {
            if let Some(command) = entry
                .get("command")
                .and_then(|v| v.as_str())
                .filter(|s| !s.trim().is_empty())
            {
                let args: Vec<String> = entry
                    .get("args")
                    .and_then(|v| v.as_array())
                    .map(|a| {
                        a.iter()
                            .filter_map(|s| s.as_str().map(str::to_owned))
                            .collect()
                    })
                    .unwrap_or_default();
                let env_map = string_map_from_value(entry.get("env"));
                let transport = json!({
                    "type": "stdio",
                    "command": command,
                    "args": args,
                    "env": env_map,
                });
                build_external_candidate(provider_id, source_path, &name, &entry, transport)
            } else if let Some(url) = entry
                .get("url")
                .and_then(|v| v.as_str())
                .filter(|s| !s.trim().is_empty())
            {
                let headers = string_map_from_value(
                    entry.get("http_headers").or_else(|| entry.get("headers")),
                );
                let transport = json!({
                    "type": "http",
                    "url": url,
                    "headers": headers,
                });
                build_external_candidate(provider_id, source_path, &name, &entry, transport)
            } else {
                None
            }
        })
        .collect()
}

fn parse_toml_mcp_tables(text: &str) -> BTreeMap<String, Map<String, Value>> {
    let mut tables: BTreeMap<String, Map<String, Value>> = BTreeMap::new();
    let mut current_name: Option<String> = None;
    let mut current_subtable: Option<String> = None;

    for raw_line in text.lines() {
        let line = strip_toml_comment(raw_line).trim();
        if line.is_empty() {
            continue;
        }
        if line.starts_with('[') && line.ends_with(']') {
            let header = line[1..line.len() - 1].trim();
            if let Some(rest) = header.strip_prefix("mcp_servers.") {
                let mut parts = rest.splitn(2, '.');
                let server_name = parts
                    .next()
                    .unwrap_or("")
                    .trim_matches('"')
                    .trim_matches('\'');
                let sub = parts
                    .next()
                    .map(|s| s.trim_matches('"').trim_matches('\'').to_owned());
                if !server_name.is_empty() {
                    current_name = Some(server_name.to_owned());
                    current_subtable = sub;
                    tables.entry(server_name.to_owned()).or_default();
                } else {
                    current_name = None;
                    current_subtable = None;
                }
            } else {
                current_name = None;
                current_subtable = None;
            }
            continue;
        }
        let Some(name) = &current_name else {
            continue;
        };
        let Some((key_raw, val_raw)) = line.split_once('=') else {
            continue;
        };
        let key = key_raw
            .trim()
            .trim_matches('"')
            .trim_matches('\'')
            .to_owned();
        let val = parse_toml_scalar_or_array(val_raw.trim());
        let entry = tables.entry(name.clone()).or_default();
        if let Some(sub) = &current_subtable {
            let sub_obj = entry
                .entry(sub.clone())
                .or_insert_with(|| Value::Object(Map::new()));
            if let Some(m) = sub_obj.as_object_mut() {
                m.insert(key, val);
            }
        } else {
            entry.insert(key, val);
        }
    }
    tables
}

fn strip_toml_comment(line: &str) -> &str {
    let mut in_sq = false;
    let mut in_dq = false;
    let mut escaped = false;
    for (idx, ch) in line.char_indices() {
        if escaped {
            escaped = false;
            continue;
        }
        match ch {
            '\\' if in_dq => escaped = true,
            '"' if !in_sq => in_dq = !in_dq,
            '\'' if !in_dq => in_sq = !in_sq,
            '#' if !in_sq && !in_dq => return &line[..idx],
            _ => {}
        }
    }
    line
}

fn parse_toml_scalar_or_array(raw: &str) -> Value {
    if raw == "true" {
        return json!(true);
    }
    if raw == "false" {
        return json!(false);
    }
    if let Ok(n) = raw.parse::<i64>() {
        return json!(n);
    }
    if (raw.starts_with('"') && raw.ends_with('"') && raw.len() >= 2)
        || (raw.starts_with('\'') && raw.ends_with('\'') && raw.len() >= 2)
    {
        return json!(&raw[1..raw.len() - 1]);
    }
    if raw.starts_with('[') && raw.ends_with(']') {
        let inner = raw[1..raw.len() - 1].trim();
        if inner.is_empty() {
            return json!([]);
        }
        let items: Vec<Value> = inner
            .split(',')
            .map(|part| parse_toml_scalar_or_array(part.trim()))
            .collect();
        return Value::Array(items);
    }
    json!(raw)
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
        let args: Vec<String> = obj
            .get("args")
            .and_then(|v| v.as_array())
            .map(|a| {
                a.iter()
                    .filter_map(|s| s.as_str().map(str::to_owned))
                    .collect()
            })
            .unwrap_or_default();
        let env_map = string_map_from_value(obj.get("env").or_else(|| obj.get("environment")));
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
    let headers = string_map_from_value(obj.get("headers"));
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
    let timeout_ms = entry
        .get("timeoutMs")
        .or_else(|| entry.get("timeout"))
        .and_then(|v| v.as_u64())
        .filter(|v| *v > 0)
        .unwrap_or(DEFAULT_MCP_TIMEOUT_MS);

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

fn string_map_from_value(val: Option<&Value>) -> Map<String, Value> {
    val.and_then(|v| v.as_object())
        .map(|obj| {
            obj.iter()
                .filter_map(|(k, v)| v.as_str().map(|s| (k.clone(), json!(s))))
                .collect()
        })
        .unwrap_or_default()
}

fn read_bounded_text(path: &Path) -> Option<String> {
    let meta = fs::metadata(path).ok()?;
    if !meta.is_file() || meta.len() as usize > MAX_CONFIG_BYTES {
        return None;
    }
    fs::read_to_string(path).ok()
}

fn format_display_path(base_home: &Path, display_home: Option<&str>, full: &Path) -> String {
    if let Some(dhome) = display_home
        && let Ok(rel) = full.strip_prefix(base_home)
    {
        let suffix = rel.to_string_lossy().replace('\\', "/");
        return format!("{}/{}", dhome.trim_end_matches('/'), suffix);
    }
    full.to_string_lossy().into_owned()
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
