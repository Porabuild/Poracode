//! Factory Droid's ACP quirks.

use serde_json::{Value, json};

use super::acp_questions::ElicitationShape;
use super::acp_steering::SteeringProfile;
use super::mcp_delivery::McpAssumption;

/// Droid from 1.30 folds a marked prompt into the running turn.
pub(super) const STEERING: SteeringProfile = SteeringProfile {
    accepts_non_text: false,
    replies_in_new_message: false,
    offered: |init| init.agent_capabilities.meta["factory"]["promptWhileRunning"] == true,
    wire: super::acp_steering::SteeringWire::Prompt(|| json!({"factory":{"delivery":"steer"}})),
};

/// Droid before 1.30 connects HTTP MCP servers without advertising it.
pub(super) const MCP: McpAssumption = McpAssumption {
    http: true,
    stdio_may_fail: false,
};

/// The registry's id for Droid. An instance installed under it is this
/// provider's CLI and gets the same behavior.
pub(super) const REGISTRY_AGENT: &str = "factory-droid";

/// Droid's `AskUser` asks for its own answer as an `other` choice beside a
/// `<key>_other` field. The chat shows the two as one question with a text box.
pub(super) const ELICITATION: ElicitationShape = ElicitationShape {
    present: join_other_answers,
    answer: split_other_answers,
};

const OTHER: &str = "other";
const OTHER_TITLE: &str = "Other answer";
const OTHER_DESCRIPTION: &str = "Enter your answer here if you select Other answer.";

struct OtherPair {
    key: String,
    /// The presets the question offers besides `other`.
    presets: Vec<String>,
    /// The field as shown.
    shown: Value,
}

fn is_other(value: &Value, title: &Value) -> bool {
    value == OTHER && title == OTHER_TITLE
}

/// `schema` without its `other` choice, and the choices left.
fn without_other(schema: &Value) -> Option<(Value, Vec<String>)> {
    for combinator in ["oneOf", "anyOf"] {
        let Some(entries) = schema[combinator].as_array() else {
            continue;
        };
        if !entries.iter().any(|e| is_other(&e["const"], &e["title"])) {
            continue;
        }
        let kept: Vec<Value> = entries
            .iter()
            .filter(|e| !is_other(&e["const"], &e["title"]))
            .cloned()
            .collect();
        let presets: Vec<String> = kept
            .iter()
            .filter_map(|e| e["const"].as_str().map(str::to_owned))
            .collect();
        let mut shown = schema.clone();
        shown[combinator] = Value::Array(kept);
        return (!presets.is_empty()).then_some((shown, presets));
    }
    let values = schema["enum"].as_array()?;
    let names = schema["enumNames"].as_array()?;
    let other = values
        .iter()
        .enumerate()
        .position(|(at, value)| names.get(at).is_some_and(|name| is_other(value, name)))?;
    let drop = |list: &[Value]| {
        let mut list = list.to_vec();
        list.remove(other);
        Value::Array(list)
    };
    let mut shown = schema.clone();
    shown["enum"] = drop(values);
    shown["enumNames"] = drop(names);
    let presets: Vec<String> = shown["enum"]
        .as_array()?
        .iter()
        .filter_map(|value| value.as_str().map(str::to_owned))
        .collect();
    (!presets.is_empty()).then_some((shown, presets))
}

fn other_pairs(params: &Value) -> Vec<OtherPair> {
    let schema = &params["requestedSchema"];
    let Some(properties) = schema["properties"].as_object() else {
        return Vec::new();
    };
    if params["mode"] != "form" {
        return Vec::new();
    }
    let required = |key: &str| {
        schema["required"]
            .as_array()
            .is_some_and(|required| required.iter().any(|name| name == key))
    };
    properties
        .iter()
        .filter_map(|(key, field)| {
            let other_key = format!("{key}_{OTHER}");
            let companion = properties.get(&other_key)?;
            let free_text = companion["type"] == "string"
                && !required(&other_key)
                && ["oneOf", "anyOf", "enum"]
                    .iter()
                    .all(|k| companion[k].as_array().is_none_or(Vec::is_empty))
                && (companion["description"] == OTHER_DESCRIPTION
                    || companion["title"]
                        .as_str()
                        .is_some_and(|title| title.ends_with(": Other answer")));
            if !free_text {
                return None;
            }
            let (mut shown, presets) = match field["type"].as_str()? {
                "string" => without_other(field)?,
                "array" => {
                    let (items, presets) = without_other(&field["items"])?;
                    let mut shown = field.clone();
                    shown["items"] = items;
                    (shown, presets)
                }
                _ => return None,
            };
            shown["allowCustom"] = json!(true);
            Some(OtherPair {
                key: key.clone(),
                presets,
                shown,
            })
        })
        .collect()
}

fn join_other_answers(params: &Value) -> Value {
    let mut shown = params.clone();
    for pair in other_pairs(params) {
        let other_key = format!("{}_{OTHER}", pair.key);
        let schema = &mut shown["requestedSchema"];
        if let Some(properties) = schema["properties"].as_object_mut() {
            properties.remove(&other_key);
            properties.insert(pair.key, pair.shown);
        }
        if let Some(required) = schema["required"].as_array_mut() {
            required.retain(|name| name != other_key.as_str());
        }
    }
    shown
}

/// A typed answer goes back as `other` plus the text in its field.
fn split_other_answers(params: &Value, mut reply: Value) -> Value {
    if reply["action"] != "accept" {
        return reply;
    }
    let Some(content) = reply.get_mut("content").and_then(Value::as_object_mut) else {
        return reply;
    };
    for pair in other_pairs(params) {
        let preset = |value: &str| pair.presets.iter().any(|preset| preset == value);
        let other_key = format!("{}_{OTHER}", pair.key);
        let (answer, typed) = match content.get(&pair.key) {
            Some(Value::String(value)) if !value.is_empty() && !preset(value) => {
                (json!(OTHER), value.clone())
            }
            Some(Value::Array(values)) => {
                let values = values.iter().filter_map(Value::as_str);
                let (mut picked, typed): (Vec<&str>, Vec<&str>) =
                    values.partition(|value| preset(value));
                let typed: Vec<&str> = typed
                    .into_iter()
                    .filter(|value| !value.trim().is_empty())
                    .collect();
                if !typed.is_empty() {
                    picked.push(OTHER);
                }
                (json!(picked), typed.join(", "))
            }
            _ => continue,
        };
        content.insert(pair.key, answer);
        if !typed.is_empty() {
            content.insert(other_key, json!(typed));
        }
    }
    reply
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_typed_answer_replaces_the_other_choice_and_returns_to_it() {
        let option = |id: &str, title: &str| json!({"const": id, "title": title});
        let params = json!({"mode": "form", "message": "?", "requestedSchema": {
            "properties": {
                "one": {"type": "string", "oneOf": [option("a", "A"), option("other", "Other answer")]},
                "one_other": {"type": "string", "description": "Enter your answer here if you select Other answer."},
                "many": {"type": "array", "items": {"type": "string",
                    "enum": ["x", "y", "other"], "enumNames": ["X", "Y", "Other answer"]}},
                "many_other": {"type": "string", "title": "Many: Other answer"},
                // Its own choice called `other` is not Droid's.
                "kind": {"type": "string", "enum": ["a", "other"]},
                "kind_other": {"type": "string"},
            },
            "required": ["one", "many"],
        }});

        let shown = join_other_answers(&params);
        let properties = &shown["requestedSchema"]["properties"];
        assert_eq!(properties["one"]["oneOf"], json!([option("a", "A")]));
        assert_eq!(properties["one"]["allowCustom"], true);
        assert_eq!(properties["many"]["items"]["enum"], json!(["x", "y"]));
        assert_eq!(properties["many"]["items"]["enumNames"], json!(["X", "Y"]));
        assert_eq!(properties["many"]["allowCustom"], true);
        assert!(properties.get("one_other").is_none() && properties.get("many_other").is_none());
        assert_eq!(
            properties["kind"],
            params["requestedSchema"]["properties"]["kind"]
        );
        assert!(properties.get("kind_other").is_some());

        let answered = split_other_answers(
            &params,
            json!({"action": "accept", "content": {"one": "mine", "many": ["x", "z", "w"]}}),
        );
        assert_eq!(
            answered["content"],
            json!({"one": "other", "one_other": "mine",
                "many": ["x", "other"], "many_other": "z, w"})
        );
        let presets = json!({"action": "accept", "content": {"one": "a", "many": ["y"]}});
        assert_eq!(split_other_answers(&params, presets.clone()), presets);
    }
}
