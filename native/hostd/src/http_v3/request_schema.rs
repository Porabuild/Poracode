//! Checks request bodies against the published remote contract, so a malformed
//! value is refused before it can be saved, and fills in the contract's defaults.

use std::collections::{BTreeMap, HashMap};
use std::sync::{LazyLock, Mutex};

use regex::Regex;
use serde_json::{Map, Value};

// From `build.rs`: sorted `(id, JSON schema)` pairs, and the settings reply.
include!(concat!(env!("OUT_DIR"), "/contract_schemas.rs"));

/// Routes whose handler refuses a malformed body with a code clients act on,
/// such as `attachment_too_large`.
pub(super) const CHECKED_BY_HANDLER: &[&str] =
    &["attachment-upload-create", "cross-host-read-relay-register"];

#[derive(Debug, PartialEq)]
pub(super) struct Malformed;

/// Checks the JSON body of a route. Returns whether a default was filled in.
/// Some bodies are specified together with the values of their path.
pub(super) fn check_route(
    id: &str,
    path: &BTreeMap<String, String>,
    body: &mut Value,
) -> Result<bool, Malformed> {
    check(ROUTES, id, body).or_else(|malformed| {
        let mut whole = body.clone();
        let Some(map) = whole.as_object_mut().filter(|_| !path.is_empty()) else {
            return Err(malformed);
        };
        for (name, value) in path {
            map.entry(name).or_insert_with(|| value.clone().into());
        }
        check(ROUTES, id, &mut whole)?;
        *body = whole;
        Ok(true)
    })
}

/// Checks the payload of a remote procedure.
pub(super) fn check_procedure(name: &str, payload: &mut Value) -> Result<bool, Malformed> {
    check(PROCEDURES, name, payload)
}

/// Fills the defaults of a settings reply, `{"settings": …}`.
pub(super) fn fill_settings_reply(reply: &mut Value) {
    if let Ok(root) = serde_json::from_str::<Value>(SETTINGS_REPLY) {
        Schema { root: &root }.fill(&root, reply);
    }
}

/// Schemas are parsed per request: together they would hold several megabytes.
fn check(schemas: &[(&str, &str)], name: &str, value: &mut Value) -> Result<bool, Malformed> {
    let Ok(at) = schemas.binary_search_by_key(&name, |(id, _)| id) else {
        return Ok(false);
    };
    let Ok(root) = serde_json::from_str::<Value>(schemas[at].1) else {
        return Ok(false);
    };
    let schema = Schema { root: &root };
    if !schema.accepts(&root, value) {
        return Err(Malformed);
    }
    Ok(schema.fill(&root, value))
}

struct Schema<'a> {
    root: &'a Value,
}

impl<'a> Schema<'a> {
    fn resolve(&self, mut schema: &'a Value) -> &'a Value {
        while let Some(target) = schema["$ref"].as_str().and_then(|r| r.strip_prefix('#')) {
            match self.root.pointer(target) {
                Some(next) => schema = next,
                None => return &Value::Null,
            }
        }
        schema
    }

    fn accepts(&self, schema: &'a Value, value: &Value) -> bool {
        let schema = self.resolve(schema);
        ["oneOf", "anyOf"].iter().all(|key| {
            schema[*key]
                .as_array()
                .is_none_or(|variants| variants.iter().any(|v| self.accepts(v, value)))
        }) && schema.get("const").is_none_or(|only| only == value)
            && schema["enum"]
                .as_array()
                .is_none_or(|allowed| allowed.contains(value))
            && has_type(&schema["type"], value)
            && match value {
                Value::Object(map) => self.accepts_object(schema, map),
                Value::Array(items) => {
                    within(schema, "minItems", "maxItems", items.len())
                        && schema
                            .get("items")
                            .is_none_or(|item| items.iter().all(|value| self.accepts(item, value)))
                }
                Value::String(text) => accepts_text(schema, text),
                Value::Number(number) => number.as_f64().is_some_and(|number| {
                    schema["minimum"].as_f64().is_none_or(|min| number >= min)
                        && schema["maximum"].as_f64().is_none_or(|max| number <= max)
                        && schema["exclusiveMinimum"]
                            .as_f64()
                            .is_none_or(|min| number > min)
                }),
                Value::Null | Value::Bool(_) => true,
            }
            && semantic_rules(schema).all(|rule| obeys(rule, value))
    }

    fn accepts_object(&self, schema: &'a Value, map: &Map<String, Value>) -> bool {
        let required = schema["required"].as_array();
        required.is_none_or(|names| {
            names
                .iter()
                .filter_map(Value::as_str)
                .all(|name| map.contains_key(name))
        }) && map.iter().all(|(name, value)| {
            if let Some(known) = schema["properties"].get(name) {
                return self.accepts(known, value);
            }
            let rest = &schema["additionalProperties"];
            *rest != false
                && (!rest.is_object() || self.accepts(rest, value))
                && schema
                    .get("propertyNames")
                    .is_none_or(|names| self.accepts(names, &Value::String(name.clone())))
        })
    }

    /// Adds the defaults of absent keys and trims what the contract trims.
    fn fill(&self, schema: &'a Value, value: &mut Value) -> bool {
        let schema = self.resolve(schema);
        let mut changed = false;
        for key in ["oneOf", "anyOf"] {
            if let Some(variant) = schema[key]
                .as_array()
                .and_then(|variants| variants.iter().find(|v| self.accepts(v, value)))
            {
                changed |= self.fill(variant, value);
            }
        }
        match value {
            Value::Object(map) => {
                for (name, known) in schema["properties"].as_object().into_iter().flatten() {
                    if !map.contains_key(name)
                        && let Some(default) = self.resolve(known).get("default")
                    {
                        map.insert(name.clone(), default.clone());
                        changed = true;
                    }
                }
                for (name, value) in map {
                    let rest = &schema["additionalProperties"];
                    changed |= match schema["properties"].get(name) {
                        Some(known) => self.fill(known, value),
                        None => rest.is_object() && self.fill(rest, value),
                    };
                }
            }
            Value::Array(items) => {
                if let Some(item) = schema.get("items") {
                    for value in items {
                        changed |= self.fill(item, value);
                    }
                }
            }
            Value::String(text) if trims(schema) && text.trim().len() != text.len() => {
                *text = text.trim().to_owned();
                changed = true;
            }
            _ => {}
        }
        changed
    }
}

fn trims(schema: &Value) -> bool {
    schema["x-poracode-transforms"]
        .as_array()
        .is_some_and(|transforms| transforms.iter().any(|t| t == "string.trim"))
}

fn has_type(expected: &Value, value: &Value) -> bool {
    let matches = |name: &str| match name {
        "object" => value.is_object(),
        "array" => value.is_array(),
        "string" => value.is_string(),
        "boolean" => value.is_boolean(),
        "null" => value.is_null(),
        "number" => value.is_number(),
        "integer" => value.as_f64().is_some_and(|number| number.fract() == 0.0),
        _ => true,
    };
    match expected {
        Value::String(name) => matches(name),
        Value::Array(names) => names.iter().filter_map(Value::as_str).any(matches),
        _ => true,
    }
}

fn within(schema: &Value, min: &str, max: &str, length: usize) -> bool {
    let length = length as u64;
    schema[min].as_u64().is_none_or(|min| length >= min)
        && schema[max].as_u64().is_none_or(|max| length <= max)
}

fn accepts_text(schema: &Value, text: &str) -> bool {
    let text = if trims(schema) { text.trim() } else { text };
    // The contract counts the way JavaScript does.
    let bounded = schema
        .get("minLength")
        .or(schema.get("maxLength"))
        .is_some();
    (!bounded
        || within(
            schema,
            "minLength",
            "maxLength",
            text.encode_utf16().count(),
        ))
        && schema["pattern"]
            .as_str()
            .is_none_or(|pattern| matches_pattern(pattern, text))
}

/// A pattern this engine cannot express is left to the handler of the request.
fn matches_pattern(pattern: &str, text: &str) -> bool {
    static COMPILED: LazyLock<Mutex<HashMap<String, Option<Regex>>>> =
        LazyLock::new(Mutex::default);
    let mut compiled = COMPILED
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    if !compiled.contains_key(pattern) {
        compiled.insert(pattern.to_owned(), Regex::new(pattern).ok());
    }
    compiled[pattern]
        .as_ref()
        .is_none_or(|regex| regex.is_match(text))
}

fn semantic_rules(schema: &Value) -> impl Iterator<Item = &str> {
    schema["x-poracode-semanticValidators"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
}

/// Rules a schema cannot express and no handler checks on every path. The
/// others are checked where the request is handled.
fn obeys(rule: &str, value: &Value) -> bool {
    match rule {
        "mcp.reserved-name" => value["name"]
            .as_str()
            .is_none_or(|name| !crate::project_commands::reserved_mcp_name(name)),
        "mcp.valid-url" => value
            .as_str()
            .or_else(|| value["url"].as_str())
            .is_none_or(valid_mcp_url),
        _ => true,
    }
}

fn valid_mcp_url(raw: &str) -> bool {
    url::Url::parse(raw.trim()).is_ok_and(|url| {
        matches!(url.scheme(), "http" | "https")
            && url.username().is_empty()
            && url.password().is_none()
            && url.fragment().is_none_or(str::is_empty)
    })
}

#[cfg(test)]
mod tests;
