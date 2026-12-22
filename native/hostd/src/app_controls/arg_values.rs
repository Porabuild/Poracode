//! Argument checks shared by the tool groups.

use serde_json::Value;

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
