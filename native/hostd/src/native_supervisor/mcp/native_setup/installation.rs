//! One agent config file and the manifest of what Poracode installed in it.
//!
//! The manifest, `<base>/native-mcp-config/<digest of the path>.json` at
//! version 1, holds only entry digests. An entry is Poracode's while it still
//! digests to a recorded value. Anything else belongs to the user.

use std::fmt::Write as _;
use std::path::{Path, PathBuf};

use serde_json::{Map, Value, json};

use super::super::sha256_hex;
use super::private_write::{self, Confine};
use super::{ConfigFormat, json_config, toml_config};

const MANIFEST_VERSION: u64 = 1;
const STALE: &str = "Native MCP configuration changed; refresh before retrying";
const BAD_MANIFEST: &str = "Unsupported native MCP ownership manifest";

pub(super) fn digest(value: &str) -> String {
    sha256_hex(value.as_bytes())
}

/// The digest of `value` with every object's keys sorted, as the manifest
/// format defines it: what `JSON.stringify` prints for the sorted value.
pub(super) fn entry_digest(value: &Value) -> String {
    let mut text = String::new();
    stringify(value, &mut text);
    digest(&text)
}

/// JavaScript lists array-index keys first, in numeric order.
fn array_index(key: &str) -> Option<u32> {
    let canonical = key == "0" || !key.starts_with('0');
    key.bytes()
        .all(|byte| byte.is_ascii_digit())
        .then(|| key.parse::<u32>().ok())
        .flatten()
        .filter(|index| canonical && *index < u32::MAX)
}

fn stringify(value: &Value, out: &mut String) {
    match value {
        Value::Null => out.push_str("null"),
        Value::Bool(flag) => out.push_str(if *flag { "true" } else { "false" }),
        Value::Number(number) => out.push_str(&number_text(number.as_f64().unwrap_or(f64::NAN))),
        Value::String(text) => quote(text, out),
        Value::Array(items) => {
            out.push('[');
            for (index, item) in items.iter().enumerate() {
                if index > 0 {
                    out.push(',');
                }
                stringify(item, out);
            }
            out.push(']');
        }
        Value::Object(entries) => {
            let mut sorted: Vec<_> = entries.iter().collect();
            sorted.sort_by(|(a, _), (b, _)| match (array_index(a), array_index(b)) {
                (Some(a), Some(b)) => a.cmp(&b),
                (Some(_), None) => std::cmp::Ordering::Less,
                (None, Some(_)) => std::cmp::Ordering::Greater,
                (None, None) => a.encode_utf16().cmp(b.encode_utf16()),
            });
            out.push('{');
            for (index, (key, item)) in sorted.into_iter().enumerate() {
                if index > 0 {
                    out.push(',');
                }
                quote(key, out);
                out.push(':');
                stringify(item, out);
            }
            out.push('}');
        }
    }
}

fn quote(text: &str, out: &mut String) {
    out.push('"');
    for c in text.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\u{8}' => out.push_str("\\b"),
            '\u{c}' => out.push_str("\\f"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if c < ' ' => {
                let _ = write!(out, "\\u{:04x}", u32::from(c));
            }
            c => out.push(c),
        }
    }
    out.push('"');
}

/// ECMAScript `Number::toString`.
fn number_text(number: f64) -> String {
    if !number.is_finite() {
        return "null".to_owned();
    }
    if number == 0.0 {
        return "0".to_owned();
    }
    let scientific = format!("{:e}", number.abs());
    let Some((mantissa, exponent)) = scientific.split_once('e') else {
        return scientific;
    };
    let digits = mantissa.replace('.', "");
    let count = digits.len() as i32;
    let point = exponent.parse::<i32>().unwrap_or(0) + 1;
    let sign = if number < 0.0 { "-" } else { "" };
    let body = if count <= point && point <= 21 {
        format!("{digits}{}", "0".repeat((point - count) as usize))
    } else if 0 < point && point <= 21 {
        let (whole, fraction) = digits.split_at(point as usize);
        format!("{whole}.{fraction}")
    } else if -6 < point && point <= 0 {
        format!("0.{}{digits}", "0".repeat((-point) as usize))
    } else {
        let (first, rest) = digits.split_at(1);
        let dot = if rest.is_empty() { "" } else { "." };
        format!("{first}{dot}{rest}e{:+}", point - 1)
    };
    format!("{sign}{body}")
}

pub(super) struct Snapshot {
    text: Option<String>,
    manifest_text: Option<String>,
    pub(super) entries: Map<String, Value>,
    /// Installed entries that are still exactly as written.
    pub(super) owned: Vec<String>,
    /// Installed entries the user has edited since.
    pub(super) modified: Vec<String>,
    pub(super) revision: String,
}

pub(super) struct Installation<'a> {
    path: PathBuf,
    path_text: String,
    format: &'static ConfigFormat,
    manifest_path: PathBuf,
    confine: Option<&'a Confine>,
}

fn is_digest(value: &Value) -> bool {
    value.as_str().is_some_and(|text| {
        text.len() == 64 && text.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
    })
}

fn manifest_entries(text: &str, config_path: &str) -> Result<Map<String, Value>, String> {
    let mut manifest: Value = serde_json::from_str(text).map_err(|_| BAD_MANIFEST.to_owned())?;
    let recorded = manifest["configPath"].as_str();
    if manifest["version"].as_u64() != Some(MANIFEST_VERSION) || recorded.is_none() {
        return Err(BAD_MANIFEST.to_owned());
    }
    if recorded != Some(config_path) {
        return Err("Native MCP ownership path mismatch".to_owned());
    }
    match manifest["entries"].take() {
        Value::Object(entries)
            if entries.values().all(|digests| {
                digests
                    .as_array()
                    .is_some_and(|all| !all.is_empty() && all.iter().all(is_digest))
            }) =>
        {
            Ok(entries)
        }
        _ => Err(BAD_MANIFEST.to_owned()),
    }
}

impl<'a> Installation<'a> {
    pub(super) fn new(
        path: PathBuf,
        format: &'static ConfigFormat,
        base_dir: &Path,
        confine: Option<&'a Confine>,
    ) -> Result<Self, String> {
        let path_text = path
            .to_str()
            .ok_or_else(|| "Native MCP configuration path is not text".to_owned())?
            .to_owned();
        let manifest_path = base_dir
            .join("native-mcp-config")
            .join(format!("{}.json", digest(&path_text)));
        Ok(Self {
            path,
            path_text,
            format,
            manifest_path,
            confine,
        })
    }

    pub(super) fn config_path(&self) -> &str {
        &self.path_text
    }

    #[cfg(test)]
    pub(super) fn manifest_path(&self) -> &Path {
        &self.manifest_path
    }

    fn read(&self, text: &str) -> Result<Map<String, Value>, String> {
        match self.format {
            ConfigFormat::Json(format) => json_config::read(text, format),
            ConfigFormat::Toml(format) => toml_config::read(text, format),
        }
    }

    fn edit(&self, text: &str, name: &str, entry: Option<&Value>) -> Result<String, String> {
        match self.format {
            ConfigFormat::Json(format) => json_config::write(text, name, entry, format),
            ConfigFormat::Toml(format) => toml_config::write(text, name, entry, format),
        }
    }

    /// Reads only: nothing is created.
    pub(super) fn snapshot(&self) -> Result<Snapshot, String> {
        let text = private_write::read_optional(&self.path)?;
        let manifest_text = private_write::read_optional(&self.manifest_path)?;
        let recorded = manifest_text
            .as_deref()
            .map(|manifest| manifest_entries(manifest, &self.path_text))
            .transpose()?
            .unwrap_or_default();
        let entries = self.read(text.as_deref().unwrap_or_default())?;
        let mut owned = Vec::new();
        let mut modified = Vec::new();
        for (name, digests) in &recorded {
            let Some(entry) = entries.get(name) else {
                continue;
            };
            let current = Value::String(entry_digest(entry));
            if digests.as_array().is_some_and(|all| all.contains(&current)) {
                owned.push(name.clone());
            } else {
                modified.push(name.clone());
            }
        }
        let revision = digest(&json!([text, manifest_text]).to_string());
        Ok(Snapshot {
            text,
            manifest_text,
            entries,
            owned,
            modified,
            revision,
        })
    }

    fn manifest(&self, entries: &Map<String, Value>) -> String {
        json!({
            "version": MANIFEST_VERSION,
            "configPath": self.path_text,
            "entries": entries,
        })
        .to_string()
    }

    /// Explicit settings action only. Launch and detection never call this.
    pub(super) fn apply(
        &self,
        revision: &str,
        additions: &[(String, Value)],
        removals: &[String],
    ) -> Result<(), String> {
        let before = self.snapshot()?;
        if before.revision != revision {
            return Err(STALE.to_owned());
        }
        private_write::reject_links(&self.path)?;
        private_write::reject_links(&self.manifest_path)?;
        let added = additions.iter().map(|(name, _)| name);
        if added
            .clone()
            .chain(removals)
            .any(|name| before.entries.contains_key(name) && !before.owned.contains(name))
        {
            return Err(
                "Native MCP server is not owned or was edited; leaving it unchanged".to_owned(),
            );
        }
        let mut next = before.text.clone().unwrap_or_default();
        for name in removals {
            next = self.edit(&next, name, None)?;
        }
        for (name, entry) in additions {
            next = self.edit(&next, name, Some(entry))?;
        }
        // Validate the whole edited document before creating anything.
        let next_entries = self.read(&next)?;
        let mut entries = Map::new();
        for name in before.owned.iter().chain(added) {
            if removals.contains(name) {
                continue;
            }
            let entry = next_entries
                .get(name)
                .ok_or_else(|| "Native MCP configuration cannot be edited safely".to_owned())?;
            entries.insert(name.clone(), json!([entry_digest(entry)]));
        }
        // Record both versions before the commit, so an interrupted update or
        // removal can be retried.
        let mut journal = entries.clone();
        for name in &before.owned {
            let Some(previous) = before.entries.get(name).map(entry_digest) else {
                continue;
            };
            let previous = Value::String(previous);
            let slot = journal
                .entry(name.clone())
                .or_insert_with(|| Value::Array(Vec::new()));
            if let Some(digests) = slot.as_array_mut()
                && !digests.contains(&previous)
            {
                digests.push(previous);
            }
        }
        let pending = self.manifest(&journal);
        private_write::write(
            &self.manifest_path,
            &pending,
            before.manifest_text.as_deref(),
            None,
        )?;
        private_write::write(&self.path, &next, before.text.as_deref(), self.confine)?;
        private_write::write(
            &self.manifest_path,
            &self.manifest(&entries),
            Some(&pending),
            None,
        )
    }
}
