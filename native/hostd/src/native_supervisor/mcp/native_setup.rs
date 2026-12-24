//! Native MCP setup: on an explicit Settings request, copies saved MCP servers
//! into an agent CLI's own config file. Nothing here runs at launch or
//! detection.
//!
//! An agent takes part by declaring a [`NativeMcpSupport`] in its provider
//! module, registered in `providers/native_mcp_support.rs`. This module knows
//! file formats and ownership, never which agent it is writing for.

mod installation;
mod json_config;
mod jsonc;
mod private_write;
pub(super) mod service;
mod toml_config;

use std::path::{Component, Path, PathBuf};

use serde_json::{Value, json};
use url::Url;

use self::installation::{Installation, Snapshot, digest};
use crate::native_supervisor::providers::profile_launch::ProfileProvider;
use crate::native_supervisor::user_mcp::{self, UserMcpServer, UserMcpTransport};

pub(crate) use json_config::JsonFormat;
pub(crate) use toml_config::TomlFormat;

/// A saved server's timeout when the user chose none.
pub(crate) const DEFAULT_TIMEOUT_MS: u64 = super::DEFAULT_MCP_TIMEOUT_MS;

pub(crate) enum ConfigFormat {
    Json(JsonFormat),
    Toml(TomlFormat),
}

/// What an agent declares to offer native setup.
pub(crate) struct NativeMcpSupport {
    /// The config file to edit, or `None` where setup is not offered.
    pub(crate) config_path: fn(&ConfigLocation<'_>) -> Option<PathBuf>,
    pub(crate) format: ConfigFormat,
    /// The entry for a saved server, or why the agent cannot express it.
    pub(crate) entry: fn(&UserMcpServer) -> Result<Value, &'static str>,
    /// Set when the agent's `kind:profile` accounts keep a config of their own.
    pub(crate) profiles: Option<&'static ProfileProvider>,
}

/// Where the agent being set up runs.
pub(crate) struct ConfigLocation<'a> {
    pub(crate) distro: Option<&'a str>,
    pub(crate) profile: Option<&'a str>,
    pub(crate) data_root: &'a Path,
    /// The host runs on Windows.
    pub(crate) windows: bool,
    /// The host's environment.
    pub(crate) variable: &'a dyn Fn(&str) -> Option<String>,
    pub(crate) wsl_home: &'a dyn Fn(&str) -> Option<String>,
}

impl ConfigLocation<'_> {
    /// A host variable that is set and not empty.
    pub(crate) fn var(&self, name: &str) -> Option<String> {
        (self.variable)(name).filter(|value| !value.is_empty())
    }

    pub(crate) fn user_home(&self) -> Option<String> {
        self.var(if self.windows { "USERPROFILE" } else { "HOME" })
    }
}

/// `base` joined with `parts` in the host's normal spelling. Ownership
/// manifests are filed under this exact text.
pub(crate) fn config_file(base: &str, parts: &[&str]) -> Option<PathBuf> {
    let base = if cfg!(windows) {
        base.replace('/', "\\")
    } else {
        base.to_owned()
    };
    let mut path = PathBuf::new();
    for component in Path::new(&base).components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                path.pop();
            }
            other => path.push(other),
        }
    }
    path.extend(parts);
    path.is_absolute().then_some(path)
}

fn status(supported: bool, issue: Option<&str>) -> Value {
    let mut status = json!({
        "supported": supported,
        "candidates": [],
        "installedNames": [],
        "modifiedNames": [],
    });
    if let Some(issue) = issue {
        status["issue"] = json!(issue);
    }
    status
}

struct Candidate<'a> {
    saved: &'a Value,
    id: String,
    name: String,
    target: String,
    eligible: bool,
    conflict: bool,
    installed: bool,
}

/// The saved server as launches read it, whether or not it is enabled.
fn saved_server(saved: &Value) -> Option<UserMcpServer> {
    let mut server = saved.clone();
    server
        .as_object_mut()?
        .insert("enabled".into(), true.into());
    user_mcp::parse_saved(&server)
}

fn candidates<'a>(
    support: &NativeMcpSupport,
    snapshot: &Snapshot,
    servers: &'a [Value],
) -> Vec<Candidate<'a>> {
    servers
        .iter()
        .filter_map(|saved| {
            let server = saved_server(saved)?;
            let target = match &server.transport {
                UserMcpTransport::Stdio { command, .. } => command.clone(),
                // The origin only: a path or query may carry a token.
                UserMcpTransport::Http { url, .. } | UserMcpTransport::Sse { url, .. } => {
                    Url::parse(url.trim()).ok()?.origin().ascii_serialization()
                }
            };
            // A repeated name or id cannot be mapped to one native entry.
            let repeated = servers
                .iter()
                .filter(|other| other["name"] == saved["name"] || other["id"] == saved["id"])
                .count()
                > 1;
            let eligible = saved["enabled"].as_bool().unwrap_or(true)
                && server.name != "__proto__"
                && !repeated
                && (support.entry)(&server).is_ok();
            let installed = snapshot.owned.contains(&server.name);
            Some(Candidate {
                saved,
                conflict: snapshot.entries.contains_key(&server.name) && !installed,
                installed,
                eligible,
                target,
                id: server.id,
                name: server.name,
            })
        })
        .collect()
}

fn revision(snapshot: &Snapshot, servers: &[Value]) -> String {
    let servers = Value::Array(servers.to_vec());
    digest(&format!("{}{servers}", snapshot.revision))
}

fn describe(
    support: &NativeMcpSupport,
    installation: &Installation<'_>,
    snapshot: &Snapshot,
    servers: &[Value],
) -> Value {
    let candidates: Vec<Value> = candidates(support, snapshot, servers)
        .into_iter()
        .map(|candidate| {
            json!({
                "id": candidate.id,
                "name": candidate.name,
                "target": candidate.target,
                "eligible": candidate.eligible,
                "conflict": candidate.conflict,
                "installed": candidate.installed,
            })
        })
        .collect();
    json!({
        "supported": true,
        "configPath": installation.config_path(),
        "revision": revision(snapshot, servers),
        "candidates": candidates,
        "installedNames": snapshot.owned,
        "modifiedNames": snapshot.modified,
    })
}

fn inspect(
    support: &NativeMcpSupport,
    installation: &Installation<'_>,
    servers: &[Value],
) -> Value {
    match installation.snapshot() {
        Ok(snapshot) => describe(support, installation, &snapshot, servers),
        Err(_) => status(true, Some("invalid-config")),
    }
}

/// The user's choice, made against the status with this `revision`.
struct Selection {
    revision: String,
    install_ids: Vec<String>,
    remove_names: Vec<String>,
}

/// True when the config changed hands; false for an empty selection.
/// `open` unseals a transport's secrets, and runs only for chosen servers.
fn apply(
    support: &NativeMcpSupport,
    installation: &Installation<'_>,
    servers: &[Value],
    selection: &Selection,
    open: &dyn Fn(&mut Value) -> Result<(), String>,
) -> Result<bool, String> {
    let snapshot = installation.snapshot()?;
    if revision(&snapshot, servers) != selection.revision {
        return Err(
            "Native MCP setup changed or is unavailable; refresh before retrying".to_owned(),
        );
    }
    if selection.install_ids.is_empty() && selection.remove_names.is_empty() {
        return Ok(false);
    }
    let candidates = candidates(support, &snapshot, servers);
    let refused = || "Native MCP server cannot be installed".to_owned();
    let mut additions: Vec<(String, Value)> = Vec::new();
    for id in &selection.install_ids {
        let candidate = candidates
            .iter()
            .find(|candidate| &candidate.id == id)
            .filter(|candidate| candidate.eligible && !candidate.conflict)
            .ok_or_else(refused)?;
        if additions.iter().any(|(name, _)| name == &candidate.name) {
            continue;
        }
        let mut saved = candidate.saved.clone();
        open(&mut saved["transport"])?;
        let server = saved_server(&saved).ok_or_else(refused)?;
        additions.push((candidate.name.clone(), (support.entry)(&server)?));
    }
    if selection.remove_names.iter().any(|name| {
        !snapshot.owned.contains(name) || additions.iter().any(|(added, _)| added == name)
    }) {
        return Err("Native MCP removal is not owned or conflicts with installation".to_owned());
    }
    installation.apply(&snapshot.revision, &additions, &selection.remove_names)?;
    Ok(true)
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used)]
mod tests;
