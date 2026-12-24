//! A TOML config that keeps each installed server in a marked block, so the
//! file around it is never rewritten.

use serde_json::{Map, Value, json};
use toml_edit::{DocumentMut, Item};

use super::installation::{digest, entry_digest};
use super::jsonc::line_ending;

const INVALID: &str = "Invalid native MCP configuration";
const BAD_MARKERS: &str = "Invalid native MCP ownership markers";
const MAX_SAFE_INTEGER: u64 = (1 << 53) - 1;

pub(crate) struct TomlFormat {
    /// The top-level table holding one table per server.
    pub(crate) table: &'static str,
}

fn markers(name: &str) -> (String, String) {
    let id = digest(name)[..16].to_owned();
    (
        format!("# BEGIN Poracode MCP {id}"),
        format!("# END Poracode MCP {id}"),
    )
}

/// The byte range from the start marker through the end marker.
fn block(text: &str, name: &str) -> Result<Option<(usize, usize)>, String> {
    let (start, end) = markers(name);
    let mut starts = text.match_indices(&start).map(|(at, _)| at);
    let mut ends = text.match_indices(&end).map(|(at, _)| at);
    match (starts.next(), ends.next()) {
        (None, None) => Ok(None),
        (Some(from), Some(to)) if from < to && starts.next().is_none() && ends.next().is_none() => {
            Ok(Some((from, to + end.len())))
        }
        _ => Err(BAD_MARKERS.to_owned()),
    }
}

/// The value as the previous implementation's TOML reader reported it, which
/// saved ownership digests depend on.
fn to_value(item: &toml_edit::Value) -> Result<Value, String> {
    Ok(match item {
        toml_edit::Value::String(text) => Value::String(text.value().clone()),
        toml_edit::Value::Integer(number) => {
            let number = *number.value();
            if number.unsigned_abs() > MAX_SAFE_INTEGER {
                return Err(INVALID.to_owned());
            }
            Value::from(number)
        }
        toml_edit::Value::Float(number) => {
            serde_json::Number::from_f64(*number.value()).map_or(Value::Null, Value::Number)
        }
        toml_edit::Value::Boolean(flag) => Value::Bool(*flag.value()),
        // A date object has no properties of its own, so it digests as empty.
        toml_edit::Value::Datetime(_) => json!({}),
        toml_edit::Value::Array(items) => {
            Value::Array(items.iter().map(to_value).collect::<Result<_, _>>()?)
        }
        toml_edit::Value::InlineTable(table) => {
            table_value(table.iter().map(|(key, value)| Ok((key, to_value(value)?))))?
        }
    })
}

fn item_value(item: &Item) -> Result<Value, String> {
    match item {
        Item::None => Ok(Value::Null),
        Item::Value(value) => to_value(value),
        Item::Table(table) => {
            table_value(table.iter().map(|(key, item)| Ok((key, item_value(item)?))))
        }
        Item::ArrayOfTables(tables) => Ok(Value::Array(
            tables
                .iter()
                .map(|table| {
                    table_value(table.iter().map(|(key, item)| Ok((key, item_value(item)?))))
                })
                .collect::<Result<_, _>>()?,
        )),
    }
}

fn table_value<'a>(
    entries: impl Iterator<Item = Result<(&'a str, Value), String>>,
) -> Result<Value, String> {
    let mut table = Map::new();
    for entry in entries {
        let (key, value) = entry?;
        if key == "__proto__" {
            return Err("Unsupported native configuration key".to_owned());
        }
        table.insert(key.to_owned(), value);
    }
    Ok(Value::Object(table))
}

fn parse(text: &str) -> Result<Value, String> {
    let document: DocumentMut = text
        .trim_start_matches('\u{feff}')
        .parse()
        // The parser's message quotes the file, so it is not passed on.
        .map_err(|_| INVALID.to_owned())?;
    item_value(document.as_item())
}

fn servers(document: &Value, format: &TomlFormat) -> Result<Map<String, Value>, String> {
    match document.get(format.table) {
        None => Ok(Map::new()),
        Some(Value::Object(servers)) => Ok(servers.clone()),
        Some(_) => Err("Invalid native MCP table".to_owned()),
    }
}

/// Each server with its marked block: the block takes part in ownership, so
/// an edit inside it, a comment included, is respected.
pub(super) fn read(text: &str, format: &TomlFormat) -> Result<Map<String, Value>, String> {
    servers(&parse(text)?, format)?
        .into_iter()
        .map(|(name, value)| {
            let marked = block(text, &name)?.map(|(from, to)| &text[from..to]);
            let entry = json!({ "value": value, "block": marked });
            Ok((name, entry))
        })
        .collect()
}

fn quoted(text: &str) -> String {
    let mut out = String::from('"');
    for c in text.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if c.is_control() => out.push_str(&format!("\\u{:04X}", u32::from(c))),
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

fn key(name: &str) -> String {
    let bare = !name.is_empty()
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'));
    if bare { name.to_owned() } else { quoted(name) }
}

fn inline(value: &Value) -> Result<String, String> {
    Ok(match value {
        Value::String(text) => quoted(text),
        Value::Bool(flag) => flag.to_string(),
        Value::Number(number) => number.to_string(),
        Value::Array(items) if items.is_empty() => "[]".to_owned(),
        Value::Array(items) => {
            let items: Result<Vec<_>, _> = items.iter().map(inline).collect();
            format!("[ {} ]", items?.join(", "))
        }
        Value::Null | Value::Object(_) => {
            return Err("Native MCP entry cannot be written as TOML".to_owned());
        }
    })
}

/// One server as `[table.name]` followed by a table per nested object.
fn render(format: &TomlFormat, name: &str, entry: &Value, eol: &str) -> Result<String, String> {
    let entry = entry
        .as_object()
        .ok_or_else(|| "Native MCP entry cannot be written as TOML".to_owned())?;
    let header = format!("{}.{}", key(format.table), key(name));
    let mut lines = vec![format!("[{header}]")];
    for (field, value) in entry.iter().filter(|(_, value)| !value.is_object()) {
        lines.push(format!("{} = {}", key(field), inline(value)?));
    }
    for (field, value) in entry {
        let Value::Object(nested) = value else {
            continue;
        };
        lines.push(String::new());
        lines.push(format!("[{header}.{}]", key(field)));
        for (field, value) in nested {
            lines.push(format!("{} = {}", key(field), inline(value)?));
        }
    }
    Ok(lines.iter().map(|line| format!("{line}{eol}")).collect())
}

fn comparable(mut document: Value, table: &str) -> String {
    if let Some(root) = document.as_object_mut()
        && root
            .get(table)
            .and_then(Value::as_object)
            .is_some_and(Map::is_empty)
    {
        root.remove(table);
    }
    entry_digest(&document)
}

/// Set the entry `name`, or remove it when `entry` is `None`.
pub(super) fn write(
    text: &str,
    name: &str,
    entry: Option<&Value>,
    format: &TomlFormat,
) -> Result<String, String> {
    let mut expected = parse(text)?;
    let existing = servers(&expected, format)?;
    let (start, end) = markers(name);
    let mut rest = text.to_owned();
    if let Some((from, to)) = block(text, name)? {
        // Without a server of this name, the block must hold nothing but comments.
        let other = |line: &str| !line.trim().is_empty() && !line.trim_start().starts_with('#');
        if !existing.contains_key(name) && text[from..to].lines().any(other) {
            return Err(BAD_MARKERS.to_owned());
        }
        let tail = &text[to..];
        let tail = tail
            .strip_prefix("\r\n")
            .or_else(|| tail.strip_prefix('\n'))
            .unwrap_or(tail);
        rest = format!("{}{tail}", &text[..from]);
    }
    let mut servers = existing;
    servers.remove(name);
    let next = match entry {
        None => rest,
        Some(entry) => {
            servers.insert(name.to_owned(), entry.clone());
            let eol = line_ending(text);
            let gap = if rest.is_empty() || rest.ends_with('\n') {
                ""
            } else {
                eol
            };
            let body = render(format, name, entry, eol)?;
            format!("{rest}{gap}{start}{eol}{body}{end}{eol}")
        }
    };
    // The edit must change the one server and nothing else.
    expected[format.table] = Value::Object(servers);
    if comparable(parse(&next)?, format.table) != comparable(expected, format.table) {
        return Err("Native MCP configuration cannot be edited safely".to_owned());
    }
    Ok(next)
}
