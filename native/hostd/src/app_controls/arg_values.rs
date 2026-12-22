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

/// One page of `rows` under `key`, chosen by the `offset` and `limit` arguments.
pub(super) fn page(
    args: &Value,
    key: &str,
    rows: Vec<Value>,
    default_limit: u64,
) -> Result<Value, String> {
    let offset = args["offset"].as_u64().unwrap_or(0);
    let limit = args["limit"].as_u64().unwrap_or(default_limit);
    let count = rows.len();
    let offset = usize::try_from(offset).unwrap_or(usize::MAX);
    let limit = usize::try_from(limit).unwrap_or(usize::MAX);
    let end = offset.saturating_add(limit);
    let rows: Vec<Value> = rows.into_iter().skip(offset).take(limit).collect();
    let mut reply = json!({ "count": count });
    reply[key] = json!(rows);
    if end < count {
        reply["nextOffset"] = json!(end);
    }
    Ok(reply)
}
