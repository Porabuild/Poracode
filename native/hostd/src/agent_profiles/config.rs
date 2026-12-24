//! The pieces of the TypeScript profile schemas that drivers share.

use serde_json::{Map, Value};

pub(super) fn invalid(field: &str) -> String {
    format!("Invalid profile config at \"{field}\".")
}

pub(super) fn object<'a>(value: &'a Value, field: &str) -> Result<&'a Map<String, Value>, String> {
    value.as_object().ok_or_else(|| invalid(field))
}

pub(super) fn array<'a>(
    value: &'a Value,
    field: &str,
    max: usize,
) -> Result<&'a Vec<Value>, String> {
    value
        .as_array()
        .filter(|items| items.len() <= max)
        .ok_or_else(|| invalid(field))
}

pub(super) fn strings(
    value: &Value,
    field: &str,
    max_items: usize,
    max_len: usize,
) -> Result<(), String> {
    for item in array(value, field, max_items)? {
        if !item
            .as_str()
            .is_some_and(|text| !text.is_empty() && text.len() <= max_len)
        {
            return Err(invalid(field));
        }
    }
    Ok(())
}

pub(super) fn required_string(
    config: &Map<String, Value>,
    field: &str,
    max_len: usize,
) -> Result<(), String> {
    if !config.contains_key(field) {
        return Err(invalid(field));
    }
    optional_string(config, field, max_len)
}

pub(super) fn optional_string(
    config: &Map<String, Value>,
    field: &str,
    max_len: usize,
) -> Result<(), String> {
    match config.get(field) {
        None => Ok(()),
        Some(value)
            if value
                .as_str()
                .is_some_and(|text| !text.is_empty() && text.len() <= max_len) =>
        {
            Ok(())
        }
        Some(_) => Err(invalid(field)),
    }
}

pub(super) fn one_of<'a>(
    value: &'a Value,
    field: &str,
    allowed: &[&str],
) -> Result<&'a str, String> {
    value
        .as_str()
        .filter(|text| allowed.contains(text))
        .ok_or_else(|| invalid(field))
}

/// Endpoint and model fields of a route to a model server the user runs.
pub(super) fn route_fields(route: &Map<String, Value>) -> Result<(), String> {
    if let Some(endpoint) = route.get("endpoint") {
        let valid = endpoint.as_str().is_some_and(|raw| {
            raw.len() <= 2048
                && url::Url::parse(raw).is_ok_and(|url| {
                    matches!(url.scheme(), "http" | "https")
                        && url.username().is_empty()
                        && url.password().is_none()
                })
        });
        if !valid {
            return Err(invalid("endpoint"));
        }
    }
    for field in ["model", "baseModel"] {
        if route.get(field).is_some_and(|value| {
            value
                .as_str()
                .is_none_or(|text| text.trim().is_empty() || text.trim().len() > 200)
        }) {
            return Err(invalid(field));
        }
    }
    if route.get("contextLength").is_some_and(|value| {
        value
            .as_u64()
            .is_none_or(|length| !(1_000..=10_000_000).contains(&length))
    }) {
        return Err(invalid("contextLength"));
    }
    Ok(())
}

/// A context alias records both its length and the model behind it.
pub(super) fn context_pair(route: &Map<String, Value>) -> Result<(), String> {
    match (
        route.contains_key("contextLength"),
        route.contains_key("baseModel"),
    ) {
        (true, false) => Err(invalid("baseModel")),
        (false, true) => Err(invalid("contextLength")),
        _ => Ok(()),
    }
}

/// The optional `local` route of a profile config.
pub(super) fn local_route(config: &Map<String, Value>) -> Result<(), String> {
    let Some(route) = config.get("local") else {
        return Ok(());
    };
    let route = object(route, "local")?;
    for field in ["endpoint", "model"] {
        if !route.contains_key(field) {
            return Err(invalid(field));
        }
    }
    route_fields(route)?;
    context_pair(route)
}
