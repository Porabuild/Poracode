//! The triggers and `workflow_dispatch` inputs a workflow file declares.

use super::*;

const INPUT_TYPES: [&str; 5] = ["boolean", "choice", "environment", "number", "string"];

fn scalar(value: &Value) -> Option<&Value> {
    (value.is_string() || value.is_number() || value.is_boolean()).then_some(value)
}

fn input(name: &str, config: &Value) -> Value {
    let kind = config["type"]
        .as_str()
        .filter(|kind| INPUT_TYPES.contains(kind))
        .unwrap_or("string");
    let options: Vec<String> = review::rows(&config["options"])
        .iter()
        .filter_map(scalar)
        .map(|option| {
            option
                .as_str()
                .map_or_else(|| option.to_string(), str::to_owned)
        })
        .collect();
    let mut input = json!({
        "name": name,
        "description": review::str_of(&config["description"]),
        "required": config["required"] == true,
        "type": kind,
        "options": options,
    });
    if let Some(default) = scalar(&config["default"]) {
        input["defaultValue"] = default.clone();
    }
    input
}

/// `dispatchable`, `triggers` and `inputs` of a workflow definition.
pub(super) fn parse(yaml: &str) -> Result<(bool, Vec<String>, Vec<Value>), String> {
    let root: Value = serde_saphyr::from_str(yaml)
        .map_err(|_| "The workflow file is not valid YAML.".to_owned())?;
    let on = &root["on"];
    let triggers: Vec<String> = match on {
        Value::String(trigger) => vec![trigger.clone()],
        Value::Array(listed) => listed
            .iter()
            .filter_map(|trigger| trigger.as_str().map(str::to_owned))
            .collect(),
        Value::Object(map) => map.keys().cloned().collect(),
        _ => Vec::new(),
    };
    let inputs = on["workflow_dispatch"]["inputs"]
        .as_object()
        .map(|inputs| {
            inputs
                .iter()
                .map(|(name, config)| input(name, config))
                .collect()
        })
        .unwrap_or_default();
    let dispatchable = triggers
        .iter()
        .any(|trigger| trigger == "workflow_dispatch");
    Ok((dispatchable, triggers, inputs))
}
