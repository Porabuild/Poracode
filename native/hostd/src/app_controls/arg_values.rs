//! Reads single argument values for the tool groups.

use serde_json::{Value, json};

/// Refuses arguments a tool does not take.
pub(super) fn only(args: &Value, allowed: &[&str]) -> Result<(), String> {
    let unknown = args
        .as_object()
        .and_then(|args| args.keys().find(|key| !allowed.contains(&key.as_str())));
    match unknown {
        Some(key) => Err(format!("Unknown argument: {key}")),
        None => Ok(()),
    }
}

/// An absent or null argument is `None`.
pub(super) fn opt_str<'a>(args: &'a Value, key: &str) -> Result<Option<&'a str>, String> {
    match &args[key] {
        Value::Null => Ok(None),
        Value::String(text) if !text.is_empty() => Ok(Some(text)),
        _ => Err(format!("{key} must be a non-empty string.")),
    }
}

pub(super) fn opt_choice<'a>(
    args: &'a Value,
    key: &str,
    choices: &[&str],
) -> Result<Option<&'a str>, String> {
    let value = opt_str(args, key)?;
    if value.is_some_and(|value| !choices.contains(&value)) {
        return Err(format!("{key} must be one of: {}.", choices.join(", ")));
    }
    Ok(value)
}

pub(super) fn choice<'a>(args: &'a Value, key: &str, choices: &[&str]) -> Result<&'a str, String> {
    opt_choice(args, key, choices)?.ok_or_else(|| format!("{key} is required"))
}

pub(super) fn opt_bool(args: &Value, key: &str) -> Result<Option<bool>, String> {
    match &args[key] {
        Value::Null => Ok(None),
        Value::Bool(flag) => Ok(Some(*flag)),
        _ => Err(format!("{key} must be a boolean.")),
    }
}

pub(super) fn opt_int(args: &Value, key: &str, min: u64, max: u64) -> Result<Option<u64>, String> {
    match &args[key] {
        Value::Null => Ok(None),
        value => value
            .as_u64()
            .filter(|number| (min..=max).contains(number))
            .map(Some)
            .ok_or_else(|| format!("{key} must be an integer between {min} and {max}.")),
    }
}

/// One page of `rows` under `key`, chosen by the `offset` and `limit` arguments.
pub(super) fn page(
    args: &Value,
    key: &str,
    rows: Vec<Value>,
    default_limit: u64,
) -> Result<Value, String> {
    let offset = opt_int(args, "offset", 0, u64::from(u32::MAX))?.unwrap_or(0);
    let limit = opt_int(args, "limit", 1, 200)?.unwrap_or(default_limit);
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
