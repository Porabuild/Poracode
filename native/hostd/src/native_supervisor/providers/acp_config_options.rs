//! The session controls an ACP agent advertises, described for the composer.
//!
//! Native ids, labels, groups and values are published as advertised. A role
//! marks which composer field a standard control feeds; anything that is not a
//! select or a boolean is listed as unsupported and gets no control.

use std::collections::HashMap;

use serde_json::Map;

use super::*;

/// A larger inventory is not published; the previous one stays in effect.
const MAX_BYTES: usize = 512 * 1024;

/// The exact select that drives the fast toggle, with its two value ids.
#[derive(Clone, Copy)]
pub(super) struct FastBinding {
    pub(super) config_id: &'static str,
    pub(super) disabled: &'static str,
    pub(super) enabled: &'static str,
}

fn non_empty(value: &Value) -> Option<&str> {
    value.as_str().filter(|text| !text.is_empty())
}

/// The value rows of a select, with the group each one is listed in.
fn rows<'a>(
    options: &'a Value,
    group: Option<&'a str>,
    into: &mut Vec<(&'a Value, Option<&'a str>)>,
) {
    for entry in options.as_array().into_iter().flatten() {
        if entry["value"].is_string() {
            into.push((entry, group));
        } else if let Some(name) = non_empty(&entry["group"]) {
            rows(&entry["options"], Some(name), into);
        }
    }
}

fn values(option: &Value) -> Vec<&str> {
    let mut entries = Vec::new();
    rows(&option["options"], None, &mut entries);
    entries
        .into_iter()
        .filter_map(|(entry, _)| entry["value"].as_str())
        .collect()
}

fn describe(option: &Value) -> Value {
    let mut out = Map::new();
    let id = non_empty(&option["id"]);
    let control = non_empty(&option["type"]);
    for key in ["name", "category"] {
        if let Some(text) = non_empty(&option[key]) {
            out.insert(key.to_owned(), json!(text));
        }
    }
    if let Some(id) = id {
        out.insert("id".to_owned(), json!(id));
    }
    match (control, id) {
        (Some("select"), Some(_)) => {
            let mut entries = Vec::new();
            rows(&option["options"], None, &mut entries);
            let listed: Vec<Value> = entries
                .into_iter()
                .map(|(entry, group)| {
                    let mut row = json!({ "value": entry["value"] });
                    if let Some(name) = non_empty(&entry["name"]) {
                        row["name"] = json!(name);
                    }
                    if let Some(group) = group {
                        row["group"] = json!(group);
                    }
                    row
                })
                .collect();
            let groups: Vec<Value> = option["options"]
                .as_array()
                .into_iter()
                .flatten()
                .filter(|entry| entry["options"].is_array())
                .filter_map(|entry| {
                    let mut group = json!({ "id": non_empty(&entry["group"])? });
                    if let Some(name) = non_empty(&entry["name"]) {
                        group["name"] = json!(name);
                    }
                    Some(group)
                })
                .collect();
            if let Some(current) = option["currentValue"].as_str() {
                out.insert("currentValue".to_owned(), json!(current));
            }
            out.insert("type".to_owned(), json!("select"));
            out.insert("values".to_owned(), json!(listed));
            out.insert("groups".to_owned(), json!(groups));
        }
        (Some("boolean"), Some(_)) if option["currentValue"].is_boolean() => {
            out.insert("type".to_owned(), json!("boolean"));
            out.insert("currentValue".to_owned(), option["currentValue"].clone());
        }
        _ => {
            out.insert("type".to_owned(), json!("unsupported"));
            if let Some(control) = control {
                out.insert("controlType".to_owned(), json!(control));
            }
        }
    }
    Value::Object(out)
}

fn marked_toggle_only(value: &Value) -> bool {
    match value {
        Value::Array(items) => items.iter().any(marked_toggle_only),
        Value::Object(object) => {
            object.get("toggleOnly") == Some(&Value::Bool(true))
                || object.values().any(marked_toggle_only)
        }
        _ => false,
    }
}

fn boolean_pair(option: &Value) -> bool {
    let mut lowered: Vec<String> = values(option)
        .into_iter()
        .filter(|value| !value.is_empty())
        .map(str::to_lowercase)
        .collect();
    lowered.sort_unstable();
    lowered.dedup();
    lowered == ["false", "true"]
}

fn is_thinking_toggle(option: &Value) -> bool {
    marked_toggle_only(&option["_meta"]) || boolean_pair(option)
}

/// The values of a thinking toggle that turn it off and on, when it says.
pub(super) fn toggle_values(option: &Value) -> Option<(&Value, &Value)> {
    if !is_thinking_toggle(option) {
        return None;
    }
    let mut entries = Vec::new();
    rows(&option["options"], None, &mut entries);
    entries.retain(|(entry, _)| non_empty(&entry["value"]).is_some());
    if entries.len() != 2 || entries[0].0["value"] == entries[1].0["value"] {
        return None;
    }
    let named = |words: &[&str]| -> Option<&Value> {
        let found: Vec<_> = entries
            .iter()
            .filter(|(entry, _)| {
                [&entry["value"], &entry["name"]]
                    .into_iter()
                    .filter_map(Value::as_str)
                    .any(|text| {
                        text.to_lowercase()
                            .split(|c: char| !c.is_ascii_alphanumeric())
                            .any(|word| words.contains(&word))
                    })
            })
            .map(|(entry, _)| -> &Value { &entry["value"] })
            .collect();
        (found.len() == 1).then(|| found[0])
    };
    let off = named(&["none", "off", "false", "disabled", "disable", "no"]);
    let on = named(&["default", "on", "true", "enabled", "enable", "yes"]);
    match (off, on) {
        (Some(off), Some(on)) if off != on => Some((off, on)),
        _ => None,
    }
}

fn is_context_size(value: &str) -> bool {
    value
        .strip_suffix(['k', 'K', 'm', 'M'])
        .is_some_and(|size| !size.is_empty() && size.bytes().all(|b| b.is_ascii_digit()))
}

fn roles(options: &[Value], fast: Option<FastBinding>) -> HashMap<&str, &'static str> {
    let selects = || options.iter().filter(|o| o["type"] == "select");
    let thought: Vec<&Value> = selects()
        .filter(|o| {
            o["category"] == "thought_level"
                || o["id"] == "thought_level"
                || o["id"] == "reasoning_effort"
        })
        .collect();
    let spec = |o: &&&Value| o["category"] == "thought_level";
    // The graded ladder wins over an on/off toggle filed the same way.
    let effort = thought
        .iter()
        .find(|o| spec(o) && !is_thinking_toggle(o))
        .or_else(|| thought.iter().find(|o| !is_thinking_toggle(o)))
        .or_else(|| thought.iter().find(spec))
        .or_else(|| thought.first())
        .copied();
    let mut roles = HashMap::new();
    let mut tag = |option: Option<&Value>, role: &'static str| {
        // Ids borrow from `options`, not from the option passed in.
        if let Some(id) = option.and_then(|o| non_empty(&o["id"])).and_then(|id| {
            options
                .iter()
                .find_map(|o| o["id"].as_str().filter(|x| *x == id))
        }) {
            roles.entry(id).or_insert(role);
        }
    };
    match effort {
        Some(option) if !is_thinking_toggle(option) => tag(effort, "effort"),
        Some(option) if toggle_values(option).is_some() => tag(effort, "thinking"),
        _ => {}
    }
    let toggle = thought
        .iter()
        .copied()
        .find(|o| is_thinking_toggle(o) && effort.is_none_or(|effort| effort["id"] != o["id"]));
    if toggle.and_then(toggle_values).is_some() {
        tag(toggle, "thinking");
    }
    tag(selects().find(|o| o["category"] == "mode"), "mode");
    tag(
        selects()
            .find(|o| o["category"] == "model")
            .filter(|o| effort.is_none_or(|effort| effort["id"] != o["id"])),
        "model",
    );
    let model_config = || selects().filter(|o| o["category"] == "model_config");
    let fast = match fast {
        Some(binding) => options
            .iter()
            .find(|o| o["id"] == binding.config_id)
            .filter(|o| {
                let mut advertised = values(o);
                advertised.sort_unstable();
                advertised.dedup();
                o["type"] == "select"
                    && advertised.len() == 2
                    && advertised.contains(&binding.disabled)
                    && advertised.contains(&binding.enabled)
            }),
        None => model_config().find(|o| boolean_pair(o)),
    };
    tag(fast, "fast");
    let context = model_config().find(|o| {
        let advertised = values(o);
        !advertised.is_empty() && advertised.into_iter().all(is_context_size)
    });
    tag(context, "context");
    roles
}

/// The advertised select that feeds a composer field.
pub(super) fn role_option<'a>(
    options: Option<&'a Value>,
    fast: Option<FastBinding>,
    role: &str,
) -> Option<&'a Value> {
    let options = options?.as_array()?;
    let roles = roles(options, fast);
    options.iter().find(|option| {
        option["id"]
            .as_str()
            .is_some_and(|id| roles.get(id) == Some(&role))
    })
}

/// The inventory to publish, unless it is too large to send.
pub(super) fn inventory(options: Option<&Value>, fast: Option<FastBinding>) -> Option<Value> {
    let options = options
        .and_then(Value::as_array)
        .map_or(&[][..], Vec::as_slice);
    let roles = roles(options, fast);
    let described: Vec<Value> = options
        .iter()
        .filter(|option| option.is_object() || option.is_array())
        .map(|option| {
            let mut descriptor = describe(option);
            if let Some(role) = descriptor["id"].as_str().and_then(|id| roles.get(id)) {
                descriptor["role"] = json!(role);
            }
            descriptor
        })
        .collect();
    let described = Value::Array(described);
    if described.to_string().len() > MAX_BYTES {
        eprintln!("[acp] session config options are too large to publish");
        return None;
    }
    Some(described)
}
