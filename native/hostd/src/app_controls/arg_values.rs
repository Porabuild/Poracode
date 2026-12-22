//! Reads argument values for the tool groups. `args.rs` has already held them
//! to the tool's schema.

use serde_json::{Value, json};

/// An absent or null argument is `None`.
pub(super) fn opt_str<'a>(args: &'a Value, key: &str) -> Result<Option<&'a str>, String> {
    match &args[key] {
        Value::Null => Ok(None),
        Value::String(text) if !text.is_empty() => Ok(Some(text)),
        _ => Err(format!("{key} must be a non-empty string.")),
    }
}

/// An argument the tool cannot run without.
pub(super) fn req_str<'a>(args: &'a Value, key: &str) -> Result<&'a str, String> {
    opt_str(args, key)?.ok_or_else(|| format!("{key} is required"))
}

/// `offset` and `limit` as a range of `count` rows. Without a limit or a default
/// the range runs to the last row.
pub(super) fn page_bounds(
    args: &Value,
    count: usize,
    default_limit: Option<u64>,
) -> (usize, usize) {
    let index = |value: u64| usize::try_from(value).unwrap_or(usize::MAX);
    let start = args["offset"].as_u64().map_or(0, index).min(count);
    let limit = args["limit"].as_u64().or(default_limit);
    let end = limit.map_or(count, |limit| start.saturating_add(index(limit)).min(count));
    (start, end)
}

/// One page of `rows` under `key`, with the `count` of all of them and
/// `nextOffset` while more remain.
pub(super) fn page<T>(
    args: &Value,
    key: &str,
    rows: &[T],
    default_limit: Option<u64>,
    view: impl FnMut(&T) -> Value,
) -> Value {
    let (start, end) = page_bounds(args, rows.len(), default_limit);
    let mut reply = json!({ "count": rows.len() });
    reply[key] = rows[start..end].iter().map(view).collect();
    if end < rows.len() {
        reply["nextOffset"] = json!(end);
    }
    reply
}
