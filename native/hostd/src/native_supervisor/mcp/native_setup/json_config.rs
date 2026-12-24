//! A JSON or JSONC settings file whose servers sit in one top-level table.

use serde_json::{Map, Value, json};

use super::jsonc::{self, Node};

pub(crate) struct JsonFormat {
    /// The agent accepts comments and trailing commas.
    pub(crate) comments: bool,
    /// Names the server table may use, in preference order: a file that already
    /// has one is edited there, a new file gets the first, and a file with more
    /// than one is refused.
    pub(crate) tables: &'static [&'static str],
    /// Numeric settings a newly created file starts with.
    pub(crate) defaults: &'static [(&'static str, u64)],
}

fn is_blank(text: &str) -> bool {
    text.trim_start_matches('\u{feff}').trim().is_empty()
}

fn root(text: &str, format: &JsonFormat) -> Result<(Node, &'static str), String> {
    let root = jsonc::parse(text, format.comments).map_err(|error| error.message())?;
    if root.members().is_none() {
        return Err("Invalid native MCP configuration".to_owned());
    }
    let mut present = format
        .tables
        .iter()
        .filter(|table| root.member(table).is_some());
    let table = present.next().or_else(|| format.tables.first());
    if present.next().is_some() {
        return Err("Ambiguous native MCP server tables".to_owned());
    }
    let table = table.ok_or_else(|| "No native MCP server table".to_owned())?;
    Ok((root, table))
}

pub(super) fn read(text: &str, format: &JsonFormat) -> Result<Map<String, Value>, String> {
    let text = if is_blank(text) { "{}" } else { text };
    let (root, table) = root(text, format)?;
    let Some(servers) = root.member(table) else {
        return Ok(Map::new());
    };
    match servers.value.to_value() {
        Value::Object(servers) => Ok(servers),
        _ => Err("Invalid native MCP server table".to_owned()),
    }
}

/// Set the entry `name`, or remove it when `entry` is `None`.
pub(super) fn write(
    text: &str,
    name: &str,
    entry: Option<&Value>,
    format: &JsonFormat,
) -> Result<String, String> {
    read(text, format)?;
    let input = if !is_blank(text) {
        text.to_owned()
    } else if format.defaults.is_empty() {
        "{}".to_owned()
    } else {
        let defaults: Map<String, Value> = format
            .defaults
            .iter()
            .map(|(key, value)| ((*key).to_owned(), Value::from(*value)))
            .collect();
        format!("{:#}", Value::Object(defaults))
    };
    let (node, table) = root(&input, format)?;
    let mut expected = node.to_value();
    let next = match (node.member(table), entry) {
        (Some(servers), Some(entry)) => {
            expected[table][name] = entry.clone();
            jsonc::set_member(&input, &servers.value, name, entry)
        }
        (Some(servers), None) => {
            if let Some(servers) = expected[table].as_object_mut() {
                servers.remove(name);
            }
            jsonc::remove_member(&input, &servers.value, name)
        }
        (None, Some(entry)) => {
            let servers = json!({ name: entry });
            expected[table] = servers.clone();
            jsonc::set_member(&input, &node, table, &servers)
        }
        (None, None) => return Ok(input),
    };
    // The edit must change the one entry and nothing else.
    let written = jsonc::parse(&next, format.comments).map_err(|error| error.message())?;
    if super::installation::entry_digest(&written.to_value())
        != super::installation::entry_digest(&expected)
    {
        return Err("Native MCP configuration cannot be edited safely".to_owned());
    }
    Ok(next)
}
