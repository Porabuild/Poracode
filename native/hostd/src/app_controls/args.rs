//! Holds a tool call to the input schema the tool advertises, for the JSON
//! Schema keywords those schemas use.

use serde_json::Value;

use super::*;

impl AppControlsMcpServer {
    pub(super) fn check_args(&self, name: &str, args: &Value) -> Result<(), String> {
        match self.tools_by_name.get(name) {
            Some(&index) => check_args(&self.tools[index].input_schema, args),
            None => Ok(()),
        }
    }
}

pub(super) fn check_args(schema: &Value, args: &Value) -> Result<(), String> {
    check(schema, args, "arguments")
}

fn check(schema: &Value, value: &Value, at: &str) -> Result<(), String> {
    if let Some(variants) = schema["oneOf"].as_array() {
        return check_one_of(variants, value, at);
    }
    check_type(&schema["type"], value, at)?;
    if let Some(expected) = schema.get("const")
        && value != expected
    {
        return Err(format!("{at} must be {expected}."));
    }
    if let Some(allowed) = schema["enum"].as_array()
        && !allowed.contains(value)
    {
        let allowed: Vec<String> = allowed.iter().map(Value::to_string).collect();
        return Err(format!("{at} must be one of {}.", allowed.join(", ")));
    }
    match value {
        Value::String(text) => {
            check_length(schema, text.chars().count(), at, "Length")?;
            check_pattern(schema, text, at)
        }
        Value::Number(number) => check_range(schema, number.as_f64(), at),
        Value::Array(items) => {
            check_length(schema, items.len(), at, "Items")?;
            let Some(item) = schema.get("items") else {
                return Ok(());
            };
            items
                .iter()
                .enumerate()
                .try_for_each(|(index, value)| check(item, value, &format!("{at}[{index}]")))
        }
        Value::Object(fields) => {
            for key in schema["required"].as_array().into_iter().flatten() {
                if key.as_str().is_some_and(|key| !fields.contains_key(key)) {
                    return Err(format!("{at}.{} is required.", key.as_str().unwrap_or("")));
                }
            }
            for (key, value) in fields {
                match schema["properties"].get(key) {
                    Some(property) => check(property, value, &format!("{at}.{key}"))?,
                    None if schema["additionalProperties"] == false => {
                        return Err(format!("{at}.{key} is not a recognized argument."));
                    }
                    None => check(
                        &schema["additionalProperties"],
                        value,
                        &format!("{at}.{key}"),
                    )?,
                }
            }
            Ok(())
        }
        _ => Ok(()),
    }
}

/// Variants are told apart by their `action` constant, so the error names what
/// is wrong with the chosen action.
fn check_one_of(variants: &[Value], value: &Value, at: &str) -> Result<(), String> {
    let chosen = variants.iter().find(|variant| {
        variant["properties"]["action"]["const"] == value["action"]
            && !variant["properties"]["action"]["const"].is_null()
    });
    if let Some(variant) = chosen {
        return check(variant, value, at);
    }
    if variants
        .iter()
        .any(|variant| check(variant, value, at).is_ok())
    {
        return Ok(());
    }
    let actions: Vec<&str> = variants
        .iter()
        .filter_map(|variant| variant["properties"]["action"]["const"].as_str())
        .collect();
    if actions.is_empty() {
        return Err(format!("{at} does not match any accepted form."));
    }
    Err(format!(
        "{at}.action must be one of {}.",
        actions.join(", ")
    ))
}

fn check_type(expected: &Value, value: &Value, at: &str) -> Result<(), String> {
    let matches = |name: &str| match name {
        "object" => value.is_object(),
        "array" => value.is_array(),
        "string" => value.is_string(),
        "boolean" => value.is_boolean(),
        "integer" => value.is_i64() || value.is_u64(),
        "number" => value.is_number(),
        "null" => value.is_null(),
        _ => true,
    };
    let allowed = match expected {
        Value::String(name) => matches(name),
        Value::Array(names) => names.iter().filter_map(Value::as_str).any(matches),
        _ => true,
    };
    if allowed {
        return Ok(());
    }
    Err(format!("{at} must be of type {expected}."))
}

fn check_length(schema: &Value, length: usize, at: &str, what: &str) -> Result<(), String> {
    let bound = |key: String| schema[key].as_u64().and_then(|n| usize::try_from(n).ok());
    if bound(format!("min{what}")).is_some_and(|min| length < min) {
        return Err(format!("{at} is too short."));
    }
    if bound(format!("max{what}")).is_some_and(|max| length > max) {
        return Err(format!("{at} is too long."));
    }
    Ok(())
}

fn check_pattern(schema: &Value, text: &str, at: &str) -> Result<(), String> {
    let Some(pattern) = schema["pattern"].as_str() else {
        return Ok(());
    };
    let pattern = regex::Regex::new(pattern).map_err(|error| error.to_string())?;
    if pattern.is_match(text) {
        return Ok(());
    }
    Err(format!("{at} has an invalid format."))
}

fn check_range(schema: &Value, number: Option<f64>, at: &str) -> Result<(), String> {
    let Some(number) = number else { return Ok(()) };
    if schema["minimum"].as_f64().is_some_and(|min| number < min) {
        return Err(format!("{at} must be at least {}.", schema["minimum"]));
    }
    if schema["maximum"].as_f64().is_some_and(|max| number > max) {
        return Err(format!("{at} must be at most {}.", schema["maximum"]));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn advertised_limits_are_enforced() {
        let schema = json!({
            "type": "object",
            "additionalProperties": false,
            "required": ["ids"],
            "properties": {
                "ids": { "type": "array", "minItems": 1, "maxItems": 2,
                         "items": { "type": "string", "minLength": 1 } },
                "limit": { "type": "integer", "minimum": 1, "maximum": 3 },
                "kind": { "type": "string", "enum": ["a", "b"] },
                "sha": { "type": "string", "pattern": "^[0-9a-f]+$" },
                "labels": { "type": "object", "additionalProperties": { "type": "string" } },
            },
        });
        assert_eq!(
            check(
                &schema,
                &json!({"ids":["x"],"limit":3,"sha":"a1","labels":{"any":"text"}}),
                "arguments"
            ),
            Ok(())
        );
        for bad in [
            json!({}),
            json!({"ids":[]}),
            json!({"ids":["x","y","z"]}),
            json!({"ids":[""]}),
            json!({"ids":["x"],"limit":4}),
            json!({"ids":["x"],"limit":1.5}),
            json!({"ids":["x"],"kind":"c"}),
            json!({"ids":["x"],"extra":1}),
            json!({"ids":["x"],"sha":"xyz"}),
            json!({"ids":["x"],"labels":{"any":1}}),
        ] {
            assert!(check(&schema, &bad, "arguments").is_err(), "{bad}");
        }
    }

    #[test]
    fn a_union_is_checked_against_the_chosen_action() {
        let variant = |action: &str, field: &str| {
            json!({
                "type": "object",
                "additionalProperties": false,
                "required": ["action", field],
                "properties": { "action": { "const": action }, field: { "type": "string" } },
            })
        };
        let schema = json!({ "oneOf": [variant("add", "name"), variant("drop", "id")] });
        assert_eq!(
            check(&schema, &json!({"action":"drop","id":"1"}), "a"),
            Ok(())
        );
        assert_eq!(
            check(&schema, &json!({"action":"drop","name":"1"}), "a"),
            Err("a.id is required.".to_owned())
        );
        assert_eq!(
            check(&schema, &json!({"action":"keep"}), "a"),
            Err("a.action must be one of add, drop.".to_owned())
        );
    }
}
