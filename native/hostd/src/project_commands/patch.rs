//! Validates and merges one `update` patch onto the stored project.
//!
//! The fields mirror `remoteProjectUpdatePatchSchema`. Unknown keys are ignored
//! as that schema does, which keeps identity, location, order and draft
//! configuration out of reach. `null` clears an optional field.

use std::collections::BTreeMap;

use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use super::{Outcome, ProjectCommandError, invalid, restore_mcp_servers, validate_name};

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Scripts {
    #[serde(skip_serializing_if = "Option::is_none")]
    setup_script: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    cleanup_script: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    worktree_copy_patterns: Option<Vec<String>>,
    #[serde(default)]
    actions: Vec<Action>,
}

#[derive(Deserialize, Serialize)]
struct Action {
    id: Text,
    name: Text,
    command: Text,
    #[serde(skip_serializing_if = "Option::is_none")]
    icon: Option<String>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct SearchSettings {
    #[serde(skip_serializing_if = "Option::is_none")]
    use_ignore_files: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    exclude: Option<Map<String, Value>>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "kebab-case")]
enum StorageMode {
    Global,
    ProjectRelative,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct WorktreeLocation {
    #[serde(skip_serializing_if = "Option::is_none")]
    mode: Option<StorageMode>,
    #[serde(skip_serializing_if = "Option::is_none")]
    base_path: Option<String>,
}

#[derive(Deserialize, Serialize)]
struct GitHubAccount {
    host: Text,
    login: Text,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct McpServer {
    id: Text,
    name: Text,
    #[serde(default)]
    description: String,
    #[serde(default = "enabled")]
    enabled: bool,
    #[serde(default = "mcp_timeout")]
    timeout_ms: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    disabled_tools: Option<Vec<Text>>,
    transport: Transport,
}

#[derive(Deserialize, Serialize)]
#[serde(tag = "type", rename_all = "lowercase")]
enum Transport {
    Stdio {
        command: Text,
        #[serde(default)]
        args: Vec<String>,
        #[serde(default)]
        env: BTreeMap<String, String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        cwd: Option<Text>,
    },
    Http {
        url: Text,
        #[serde(default)]
        headers: BTreeMap<String, String>,
    },
    Sse {
        url: Text,
        #[serde(default)]
        headers: BTreeMap<String, String>,
    },
}

fn enabled() -> bool {
    true
}

fn mcp_timeout() -> u64 {
    30_000
}

/// A non-empty string.
#[derive(Deserialize, Serialize)]
#[serde(try_from = "String")]
struct Text(String);

impl TryFrom<String> for Text {
    type Error = &'static str;

    fn try_from(value: String) -> Result<Self, Self::Error> {
        if value.is_empty() {
            return Err("expected a non-empty string");
        }
        Ok(Self(value))
    }
}

fn typed<T: DeserializeOwned + Serialize>(field: &str, value: &Value) -> Outcome<Value> {
    T::deserialize(value)
        .and_then(|parsed| serde_json::to_value(parsed))
        .map_err(|_| invalid(format!("{field} is not valid.")))
}

pub(super) fn apply(project: &Value, patch: &Value) -> Outcome<Value> {
    let patch = patch
        .as_object()
        .ok_or_else(|| invalid("patch is required."))?;
    let mut next = project.clone();
    for (field, value) in patch {
        let parsed = match field.as_str() {
            "icon" | "scripts" | "searchSettings" | "worktreeLocation" | "mcpServers"
            | "ghAccount" | "worktreeBaseBranch" | "pinnedBranches" | "pluginOverrides"
                if value.is_null() =>
            {
                if let Some(project) = next.as_object_mut() {
                    project.remove(field);
                }
                continue;
            }
            "name" => {
                let name = typed::<Text>(field, value)?;
                validate_name(name.as_str().unwrap_or(""))?;
                name
            }
            "icon" => {
                let icon = typed::<Text>(field, value)?;
                validate_icon(icon.as_str().unwrap_or(""))?;
                icon
            }
            "scripts" => typed::<Scripts>(field, value)?,
            "searchSettings" => {
                let settings = typed::<SearchSettings>(field, value)?;
                let flags = settings["exclude"].as_object();
                if flags.is_some_and(|flags| !flags.values().all(Value::is_boolean)) {
                    return Err(invalid("searchSettings is not valid."));
                }
                settings
            }
            "worktreeLocation" => typed::<WorktreeLocation>(field, value)?,
            "mcpServers" => {
                let Value::Array(mut servers) = typed::<Vec<McpServer>>(field, value)? else {
                    return Err(invalid("mcpServers is not valid."));
                };
                if !servers.iter().all(|server| {
                    server["name"].as_str().is_some_and(valid_mcp_name) && server["timeoutMs"] != 0
                }) {
                    return Err(invalid("mcpServers is not valid."));
                }
                restore_mcp_servers(&mut servers, &project["mcpServers"])?;
                Value::Array(servers)
            }
            "ghAccount" => typed::<GitHubAccount>(field, value)?,
            "worktreeBaseBranch" => typed::<Text>(field, value)?,
            "pinnedBranches" => typed::<Vec<Text>>(field, value)?,
            "pluginOverrides" => typed::<BTreeMap<String, bool>>(field, value)?,
            "disabled" => typed::<bool>(field, value)?,
            _ => continue,
        };
        next[field] = parsed;
    }
    Ok(next)
}

/// A server as `mcpServerSchema` stores it, with its defaults applied.
pub(crate) fn parse_mcp_server(value: &Value) -> Option<Value> {
    let server = typed::<McpServer>("mcpServers", value).ok()?;
    let valid = server["name"].as_str().is_some_and(valid_mcp_name)
        && server["timeoutMs"] != 0
        && server["transport"]["url"]
            .as_str()
            .is_none_or(crate::native_supervisor::user_mcp::valid_url);
    valid.then_some(server)
}

/// Mirrors `isValidMcpServerName`. A client cannot read a project's settings
/// back when a stored name breaks this rule.
pub(crate) fn valid_mcp_name(name: &str) -> bool {
    name.starts_with(|c: char| c.is_ascii_alphanumeric())
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'-'))
        && !reserved_mcp_name(name)
}

/// Names of the built-in servers.
pub(crate) fn reserved_mcp_name(name: &str) -> bool {
    [
        "browser",
        "crossagents",
        "chrome",
        "computer_use",
        "poracode",
    ]
    .iter()
    .any(|reserved| name.trim().eq_ignore_ascii_case(reserved))
}

/// Mirrors `parseProjectIcon` in `src/shared/projectIcon.ts`. A `file:` icon
/// resolves inside the project folder on whichever device displays it.
fn validate_icon(icon: &str) -> Outcome<()> {
    let token = |value: &str| {
        !value.is_empty()
            && value
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
    };
    let valid = if let Some(glyph) = icon.strip_prefix("lucide:") {
        glyph.split(':').count() <= 2 && glyph.split(':').all(token)
    } else if let Some(path) = icon.strip_prefix("file:") {
        !path.contains(['\0', '\\'])
            && !matches!(path.as_bytes(), [drive, b':', ..] if drive.is_ascii_alphabetic())
            && !path.split('/').any(|part| matches!(part, "" | ".."))
    } else {
        matches!(icon, "auto" | "none")
    };
    if valid {
        return Ok(());
    }
    Err(ProjectCommandError::new(
        400,
        "invalid_project_path",
        "That project icon is not allowed.",
    ))
}
