//! Packages written for other clients (`.claude-plugin`, `.codex-plugin` and
//! the like). Only their skills and MCP servers are imported; the files on disk
//! stay as their authors wrote them.

use std::collections::BTreeSet;
use std::fs;
use std::path::Path;

use serde_json::{Map, Value, json};

use super::{SKILL_FILE_NAME, read_plugin_json};
use crate::native_supervisor::plugin_mcp::valid_declaration;
use crate::portable_path::is_portable_relative_path;

/// Where a package may keep its manifest, in order of preference.
pub(super) const MANIFEST_PATHS: [&str; 7] = [
    "plugin.json",
    ".agents/plugin.json",
    ".claude-plugin/plugin.json",
    ".codex-plugin/plugin.json",
    ".cursor-plugin/plugin.json",
    ".zcode-plugin/plugin.json",
    ".agent-plugin/plugin.json",
];
const SCHEMA: &str = "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json";

/// Poracode's own format; every other manifest goes through [`adapt`].
pub(super) fn is_native(manifest_path: &str) -> bool {
    matches!(manifest_path, "plugin.json" | ".agents/plugin.json")
}

pub(super) struct Adapted {
    pub(super) manifest: Value,
    /// Package folders that hold skills, or are one.
    pub(super) skill_folders: Vec<String>,
    pub(super) mcp_servers: Vec<(String, Value)>,
    pub(super) diagnostics: Vec<Value>,
}

fn diagnostic(severity: &str, scope: &str, code: &str, message: String, target: &str) -> Value {
    json!({ "severity": severity, "scope": scope, "code": code, "message": message,
        "target": target })
}

fn unsupported(diagnostics: &mut Vec<Value>, target: &str) {
    diagnostics.push(diagnostic(
        "warning",
        "component-type",
        "package-capability-unsupported",
        format!("Poracode does not import '{target}'."),
        target,
    ));
}

/// A string, or a list of strings.
fn strings(value: &Value) -> Option<Vec<&str>> {
    match value {
        Value::String(one) => Some(vec![one.as_str()]),
        Value::Array(many) => many.iter().map(Value::as_str).collect(),
        _ => None,
    }
}

/// A declared location as a path inside the package, if it stays inside it.
fn package_path(declared: &str) -> Option<&str> {
    let path = declared.trim_start_matches("./").trim_end_matches('/');
    (is_portable_relative_path(path)).then_some(path)
}

pub(super) fn adapt(root: &Path, raw: &Value) -> Adapted {
    let mut diagnostics = Vec::new();
    for (field, default_path) in [
        ("commands", "commands"),
        ("agents", "agents"),
        ("hooks", "hooks"),
        ("rules", "rules"),
        ("apps", ".app.json"),
        ("lspServers", ".lsp.json"),
    ] {
        if !raw[field].is_null() || root.join(default_path).exists() {
            unsupported(&mut diagnostics, field);
        }
    }
    for field in [
        "ui",
        "userConfig",
        "variables",
        "settings",
        "channels",
        "outputStyles",
        "experimental",
    ] {
        if !raw[field].is_null() {
            unsupported(&mut diagnostics, field);
        }
    }
    let dependencies = &raw["dependencies"];
    if !dependencies.is_null() && dependencies.as_array().is_none_or(|list| !list.is_empty()) {
        unsupported(&mut diagnostics, "dependencies");
    }
    let mut skill_folders = vec!["skills".to_owned()];
    if !raw["skills"].is_null() {
        match strings(&raw["skills"]) {
            Some(declared) => {
                for path in declared.into_iter().filter_map(package_path) {
                    if !skill_folders.iter().any(|known| known == path) {
                        skill_folders.push(path.to_owned());
                    }
                }
            }
            None => unsupported(&mut diagnostics, "skills"),
        }
    }
    let mcp_servers = mcp_servers(root, raw, &mut diagnostics);
    Adapted {
        manifest: manifest(raw),
        skill_folders,
        mcp_servers,
        diagnostics,
    }
}

/// The standard manifest fields, plus a title. A foreign package's policy never
/// grants Poracode's own capabilities.
fn manifest(raw: &Value) -> Value {
    let text = |value: &Value| {
        value
            .as_str()
            .filter(|text| !text.is_empty())
            .map(Value::from)
    };
    let mut manifest = Map::new();
    manifest.insert("$schema".into(), json!(SCHEMA));
    manifest.insert("name".into(), raw["name"].clone());
    for key in [
        "version",
        "description",
        "homepage",
        "repository",
        "license",
    ] {
        if let Some(value) = text(&raw[key]) {
            manifest.insert(key.into(), value);
        }
    }
    let author: Map<String, Value> = ["name", "email", "url"]
        .into_iter()
        .filter_map(|key| Some((key.to_owned(), text(&raw["author"][key])?)))
        .collect();
    if !author.is_empty() {
        manifest.insert("author".into(), Value::Object(author));
    }
    if let Some(keywords) = raw["keywords"].as_array() {
        let words: Vec<Value> = keywords.iter().filter_map(text).collect();
        manifest.insert("keywords".into(), Value::Array(words));
    }
    let mut extension = json!({ "defaultEnabled": false });
    if let Some(title) =
        text(&raw["displayName"]).or_else(|| text(&raw["interface"]["displayName"]))
    {
        extension["title"] = title;
    }
    manifest.insert(
        "extensions".into(),
        json!({ "com.poracode.client": extension }),
    );
    Value::Object(manifest)
}

fn mcp_servers(root: &Path, raw: &Value, diagnostics: &mut Vec<Value>) -> Vec<(String, Value)> {
    let mut locations = vec![".mcp.json", "mcp.json"];
    if let Some(declared) = strings(&raw["mcpServers"]) {
        for path in declared.into_iter().filter_map(package_path) {
            if !locations.contains(&path) {
                locations.push(path);
            }
        }
    }
    let mut documents = Vec::new();
    for path in locations {
        if fs::symlink_metadata(root.join(path)).is_err() {
            continue;
        }
        match read_plugin_json(root, path) {
            Some(document) => documents.push(document),
            None => diagnostics.push(diagnostic(
                "error",
                "component-type",
                "mcp-unreadable",
                "Cannot read package MCP definitions.".to_owned(),
                path,
            )),
        }
    }
    if raw["mcpServers"].is_object() {
        documents.push(raw["mcpServers"].clone());
    }
    let mut seen = BTreeSet::new();
    let mut servers = Vec::new();
    for document in &documents {
        let declared = match document["mcpServers"].as_object() {
            Some(declared) => Some(declared),
            None => document.as_object(),
        };
        let Some(declared) = declared else {
            unsupported(diagnostics, "mcpServers");
            continue;
        };
        for (name, value) in declared {
            if name == "$schema" {
                continue;
            }
            let target = format!("mcp:{name}");
            if !seen.insert(name.clone()) || !value.is_object() {
                unsupported(diagnostics, &target);
                continue;
            }
            // Placeholders change how a server authenticates or starts, so one
            // this client cannot fill is never dropped silently.
            let Some(entry) = server_entry(value) else {
                unsupported(diagnostics, &target);
                continue;
            };
            if valid_declaration(&entry) {
                servers.push((name.clone(), entry));
            } else {
                diagnostics.push(diagnostic(
                    "error",
                    "mcp-server",
                    "mcp-entry-invalid",
                    format!("Unsupported MCP declaration '{name}'."),
                    name,
                ));
            }
        }
    }
    servers
}

/// Another client's spelling of a server, in the standard one. `None` when it
/// relies on a variable only that client provides.
fn server_entry(value: &Value) -> Option<Value> {
    let mut entry = value.as_object()?.clone();
    if entry.get("type").and_then(Value::as_str) == Some("http") {
        entry.insert("type".into(), json!("streamable-http"));
    }
    if !entry.contains_key("type") && entry.get("command").is_some_and(Value::is_string) {
        entry.insert("type".into(), json!("stdio"));
    }
    if entry.get("oauth_resource").is_some() && entry.get("oauth_resource") == entry.get("url") {
        entry.remove("oauth_resource");
    }
    let mut text = Value::Object(entry).to_string();
    for client in ["CLAUDE", "CODEX", "CURSOR", "ZCODE"] {
        for kind in ["ROOT", "DATA"] {
            text = text.replace(
                &format!("${{{client}_PLUGIN_{kind}}}"),
                &format!("${{PLUGIN_{kind}}}"),
            );
        }
    }
    let foreign = text.match_indices("${").any(|(at, _)| {
        !["${PLUGIN_ROOT}", "${PLUGIN_DATA}"]
            .iter()
            .any(|own| text[at..].starts_with(own))
    });
    if foreign {
        return None;
    }
    serde_json::from_str(&text).ok()
}

/// The skills in one package folder: the folder itself when it is a skill,
/// otherwise its children that are.
pub(super) fn discover_skills(
    root: &Path,
    relative: &str,
    skills: &mut Vec<Value>,
    diagnostics: &mut Vec<Value>,
) {
    let Ok(folder) = root.join(relative).canonicalize() else {
        return;
    };
    if !folder.starts_with(root) {
        diagnostics.push(diagnostic(
            "error",
            "component-type",
            "path-escapes-root",
            format!("{relative} resolves outside the package boundary."),
            relative,
        ));
        return;
    }
    if !folder.is_dir() {
        return;
    }
    let candidates = if folder.join(SKILL_FILE_NAME).is_file() {
        vec![folder.clone()]
    } else {
        let Ok(children) = fs::read_dir(&folder) else {
            return;
        };
        let mut paths: Vec<_> = children.filter_map(Result::ok).map(|e| e.path()).collect();
        paths.sort();
        paths
    };
    for candidate in candidates {
        let Ok(candidate) = candidate.canonicalize() else {
            continue;
        };
        if !candidate.is_dir() || !candidate.join(SKILL_FILE_NAME).is_file() {
            continue;
        }
        // The skill file itself may be a link out of the package.
        let inside = candidate
            .join(SKILL_FILE_NAME)
            .canonicalize()
            .is_ok_and(|file| file.starts_with(root));
        if !candidate.starts_with(root) || !inside {
            diagnostics.push(diagnostic(
                "warning",
                "skill",
                "path-escapes-root",
                "Skill directory escapes plugin root.".to_owned(),
                relative,
            ));
            continue;
        }
        let Some(name) = candidate.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        let path = candidate.to_string_lossy();
        if !skills.iter().any(|skill| skill["path"] == path.as_ref()) {
            skills.push(json!({ "folder": name, "path": path }));
        }
    }
}
