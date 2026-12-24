//! A plugin marketplace's entries, and fetching the ones that live in their own
//! repository. Marketplace files and repositories belong to other people.

use std::collections::HashSet;
use std::fs;
use std::path::Path;

use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use url::Url;
use uuid::Uuid;

use super::is_valid_plugin_name;

/// Runs one git command in a folder, without the user's configuration or hooks.
pub(super) type Git<'a> = &'a dyn Fn(&Path, &[&str]) -> Result<String, String>;

const UNAVAILABLE_DOWNLOAD: &str = "Could not download the public plugin repository.";

/// A repository without credentials or a custom transport.
pub(super) fn is_public_repository(url: &str) -> bool {
    !url.chars().any(|c| c.is_control() || c.is_whitespace())
        && Url::parse(url).is_ok_and(|parsed| {
            parsed.scheme() == "https"
                && parsed.host_str().is_some()
                && parsed.username().is_empty()
                && parsed.password().is_none()
                && parsed.query().is_none()
                && parsed.fragment().is_none()
        })
}

/// A branch or tag name that cannot be read as an option or a refspec.
pub(super) fn is_plain_reference(reference: &str) -> bool {
    !reference.is_empty()
        && !reference.starts_with('-')
        && !reference
            .chars()
            .any(|c| c.is_control() || c.is_whitespace() || ":*?[]\\".contains(c))
        && !reference.contains("..")
        && !reference.contains("@{")
}

fn is_object_id(sha: &str) -> bool {
    matches!(sha.len(), 40 | 64) && sha.bytes().all(|b| b.is_ascii_hexdigit())
}

pub(super) struct Marketplace {
    /// The name the catalog gives itself, if it gives one.
    pub(super) name: Option<String>,
    pub(super) entries: Vec<Value>,
}

/// The entries in the one shape clients read.
pub(super) fn parse(marketplace: &Value) -> Marketplace {
    let name = [
        &marketplace["interface"]["displayName"],
        &marketplace["displayName"],
    ]
    .into_iter()
    .filter_map(Value::as_str)
    .map(str::trim)
    .find(|name| !name.is_empty())
    .map(|name| name.chars().take(120).collect())
    .or_else(|| marketplace["name"].as_str().map(str::to_owned));
    let prefix = marketplace["pluginRoot"]
        .as_str()
        .or_else(|| marketplace["metadata"]["pluginRoot"].as_str())
        .unwrap_or("");
    let listed = marketplace["plugins"]
        .as_array()
        .or_else(|| marketplace["entries"].as_array());
    let mut seen = HashSet::new();
    let entries = listed
        .into_iter()
        .flatten()
        .filter_map(|item| entry(item, prefix))
        .filter(|entry| seen.insert(entry["name"].as_str().unwrap_or_default().to_owned()))
        .collect();
    Marketplace { name, entries }
}

/// `None` for an entry no client could show.
fn entry(item: &Value, prefix: &str) -> Option<Value> {
    let name = item["name"].as_str().filter(|n| is_valid_plugin_name(n))?;
    let mut unavailable = Vec::new();
    if item["policy"]["installation"] == "NOT_AVAILABLE" {
        unavailable.push("installation-policy");
    }
    let dependencies = &item["dependencies"];
    if !dependencies.is_null() && dependencies.as_array().is_none_or(|list| !list.is_empty()) {
        unavailable.push("dependencies");
    }
    let (source, reason) = source(&item["source"], prefix);
    unavailable.extend(reason);
    let mut entry = Map::new();
    entry.insert("name".into(), json!(name));
    entry.insert(
        "description".into(),
        json!(item["description"].as_str().unwrap_or("")),
    );
    if let Some(version) = item["version"].as_str() {
        entry.insert("version".into(), json!(version));
    }
    let category: String = item["category"]
        .as_str()
        .map(|c| c.split_whitespace().collect::<Vec<_>>().join(" "))
        .unwrap_or_default()
        .chars()
        .take(80)
        .collect();
    if !category.is_empty() {
        entry.insert("category".into(), json!(category));
    }
    entry.insert("source".into(), source);
    entry.insert("unavailable".into(), json!(unavailable));
    Some(Value::Object(entry))
}

/// The normalized source, and why it cannot be installed when it cannot.
pub(super) fn source(input: &Value, prefix: &str) -> (Value, Option<&'static str>) {
    let under_prefix = |path: &str| {
        let joined = [prefix, path]
            .into_iter()
            .filter(|part| !part.is_empty())
            .collect::<Vec<_>>()
            .join("/");
        (json!({ "type": "path", "path": joined }), None)
    };
    let unsupported = |kind: &str, reason| (json!({ "type": "unsupported", "kind": kind }), reason);
    if let Some(path) = input.as_str() {
        return under_prefix(path);
    }
    let kind = input["source"].as_str().unwrap_or("");
    if let ("local" | "directory", Some(path)) = (kind, input["path"].as_str()) {
        return under_prefix(path);
    }
    if input["type"] == "zip" {
        return unsupported("archive", Some("archive"));
    }
    if input.get("sha256").is_some() || input.get("headers").is_some() {
        return unsupported("source-authentication", Some("source-authentication"));
    }
    if !matches!(kind, "git" | "git-subdir" | "github" | "url") {
        let kind = if input.is_object() {
            kind
        } else {
            "missing-source"
        };
        return unsupported(kind, Some("source"));
    }
    let url = match (kind, input["repo"].as_str()) {
        ("github", Some(repo)) => Some(format!("https://github.com/{repo}.git")),
        _ => input["url"].as_str().map(str::to_owned),
    };
    let Some(url) = url.filter(|url| is_public_repository(url)) else {
        return unsupported(kind, Some("source"));
    };
    let mut source = json!({ "type": "git", "url": url,
        "path": input["path"].as_str().unwrap_or(".") });
    for key in ["ref", "sha"] {
        if let Some(value) = input[key].as_str() {
            source[key] = json!(value);
        }
    }
    (source, None)
}

/// An entry stored before its source was normalized, brought to today's shape.
pub(super) fn normalize_stored(entry: &mut Value) {
    if entry["source"]["type"].is_string() {
        return;
    }
    let (source, reason) = source(&entry["source"], "");
    entry["source"] = source;
    if let Some(reason) = reason
        && let Some(unavailable) = entry["unavailable"].as_array_mut()
    {
        unavailable.push(json!(reason));
    }
}

/// The checkout of a repository entry under `cache`, cloning it when this
/// catalog reading has not yet. Returns the folder and its commit.
pub(super) fn checkout(
    cache: &Path,
    source: &Value,
    reading: u64,
    git: Git<'_>,
) -> Result<(std::path::PathBuf, String), String> {
    let url = source["url"]
        .as_str()
        .filter(|url| is_public_repository(url))
        .ok_or_else(|| "Catalog repositories require credential-free HTTPS.".to_owned())?;
    let reference = source["ref"].as_str();
    let sha = source["sha"].as_str();
    if reference.is_some_and(|r| !is_plain_reference(r)) || sha.is_some_and(|s| !is_object_id(s)) {
        return Err("Invalid Git revision.".to_owned());
    }
    let key = Sha256::digest(format!("{reading}\n{source}").as_bytes());
    let key: String = key.iter().take(16).map(|b| format!("{b:02x}")).collect();
    let destination = cache.join(&key);
    let revision = |folder: &Path| {
        git(folder, &["rev-parse", "--verify", "HEAD"])
            .ok()
            .map(|out| out.trim().to_owned())
            .filter(|rev| is_object_id(rev))
            .ok_or_else(|| UNAVAILABLE_DOWNLOAD.to_owned())
    };
    match fs::symlink_metadata(&destination) {
        // Only a finished checkout is ever renamed to this name.
        Ok(metadata) if metadata.file_type().is_dir() => {
            let revision = revision(&destination)?;
            return Ok((destination, revision));
        }
        Ok(_) => return Err("Catalog package cache is not a folder.".to_owned()),
        Err(_) => {}
    }
    fs::create_dir_all(cache).map_err(|e| format!("Failed creating the package cache: {e}"))?;
    let staging = cache.join(format!(".clone-{}", Uuid::new_v4()));
    let fetched = (|| {
        let target = staging.to_string_lossy();
        git(
            cache,
            &[
                "clone",
                "--no-checkout",
                "--no-recurse-submodules",
                "--",
                url,
                &target,
            ],
        )?;
        let commit = match (sha, reference) {
            (Some(sha), _) => sha,
            (None, Some(reference)) => {
                git(&staging, &["fetch", "origin", reference])?;
                "FETCH_HEAD"
            }
            (None, None) => "HEAD",
        };
        git(&staging, &["reset", "--hard", commit])?;
        let found = revision(&staging)?;
        if sha.is_some_and(|sha| !sha.eq_ignore_ascii_case(&found)) {
            return Err(UNAVAILABLE_DOWNLOAD.to_owned());
        }
        fs::rename(&staging, &destination).map_err(|e| e.to_string())?;
        Ok(found)
    })();
    match fetched {
        Ok(revision) => Ok((destination, revision)),
        Err(_) => {
            let _ = fs::remove_dir_all(&staging);
            Err(UNAVAILABLE_DOWNLOAD.to_owned())
        }
    }
}
