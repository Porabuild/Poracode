//! The models and effort levels a Claude profile adds to what its probe found,
//! for profiles that point the CLI at another model provider.

use std::collections::HashSet;

use serde_json::{Map, Value, json};

use super::claude::{
    LONG_CONTEXT_SIZES, claude_context_managed_model_id, is_external_long_context_model,
};

/// The profile's permission for the standing workflow mode, not an effort level.
const ULTRACODE: &str = "ultracode";

/// Applies the `models`, `efforts`, `defaultEffort` and `modelEfforts` of a
/// profile's `config` on top of `capabilities`. A config with none of them
/// changes nothing.
pub(super) fn apply(capabilities: &mut Value, config: &Value) {
    let Some(caps) = capabilities.as_object_mut() else {
        return;
    };
    let efforts = strings(&config["efforts"]);
    if !efforts.is_empty() {
        restrict_efforts(caps, &efforts);
    }
    add_models(caps, &config["models"]);
    let known = strings(&caps.get("efforts").cloned().unwrap_or_default());
    if let Some(default) = config["defaultEffort"].as_str()
        && known.iter().any(|effort| effort == default)
    {
        caps.insert("defaultEffort".into(), json!(default));
    }
    if let Some(per_model) = config["modelEfforts"].as_object() {
        set_model_efforts(caps, per_model, &known);
    }
    if !efforts.is_empty() && !efforts.iter().any(|effort| effort == ULTRACODE) {
        caps.insert("workflowModels".into(), json!([]));
    }
}

fn strings(value: &Value) -> Vec<String> {
    value
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .map(str::to_owned)
        .collect()
}

fn keep(list: &Value, allowed: &[String]) -> Value {
    let mut kept = strings(list);
    kept.retain(|effort| allowed.contains(effort));
    json!(kept)
}

/// Narrows every effort list to the profile's levels. A list naming no known
/// level is ignored, so the picker never ends up empty.
fn restrict_efforts(caps: &mut Map<String, Value>, allowed: &[String]) {
    let next = keep(caps.get("efforts").unwrap_or(&Value::Null), allowed);
    let Some(first) = next.get(0).cloned() else {
        return;
    };
    caps.insert("efforts".into(), next);
    let keeps_default = caps
        .get("defaultEffort")
        .and_then(Value::as_str)
        .is_some_and(|default| allowed.iter().any(|effort| effort == default));
    if !keeps_default {
        caps.insert("defaultEffort".into(), first);
    }
    if let Some(per_model) = caps.get_mut("modelEfforts").and_then(Value::as_object_mut) {
        for list in per_model.values_mut() {
            *list = keep(list, allowed);
        }
    }
}

/// Appends the profile's models. One the probe already listed keeps its place
/// and takes the profile's label.
fn add_models(caps: &mut Map<String, Value>, configured: &Value) {
    let mut seen = HashSet::new();
    let mut long_context = Vec::new();
    for model in configured.as_array().into_iter().flatten() {
        let Some(id) = model["id"]
            .as_str()
            .map(str::trim)
            .filter(|id| !id.is_empty() && seen.insert(*id))
        else {
            continue;
        };
        let label = model["label"]
            .as_str()
            .map(str::trim)
            .filter(|label| !label.is_empty())
            .unwrap_or(id);
        let option = json!({"id":id, "label":label});
        let Some(models) = caps
            .entry("models")
            .or_insert_with(|| json!([]))
            .as_array_mut()
        else {
            return;
        };
        match models.iter_mut().find(|known| known["id"] == id) {
            Some(known) => *known = option,
            None => models.push(option),
        }
        // Only a model the probe never sees lacks its context windows.
        if claude_context_managed_model_id(id).is_none() && is_external_long_context_model(id) {
            long_context.push(id.to_owned());
        }
    }
    if long_context.is_empty() {
        return;
    }
    if let Some(sizes) = caps
        .entry("modelContextSizes")
        .or_insert_with(|| json!({}))
        .as_object_mut()
    {
        for id in long_context {
            sizes.entry(id).or_insert_with(|| json!(LONG_CONTEXT_SIZES));
        }
    }
}

/// The profile's own effort list per model, which also says whether the model
/// offers the workflow mode.
fn set_model_efforts(
    caps: &mut Map<String, Value>,
    per_model: &Map<String, Value>,
    known: &[String],
) {
    let mut workflow = strings(caps.get("workflowModels").unwrap_or(&Value::Null));
    for (model, list) in per_model {
        let offers = strings(list).iter().any(|effort| effort == ULTRACODE);
        workflow.retain(|listed| listed != model);
        if offers {
            workflow.push(model.clone());
        }
    }
    caps.insert("workflowModels".into(), json!(workflow));
    if let Some(current) = caps
        .entry("modelEfforts")
        .or_insert_with(|| json!({}))
        .as_object_mut()
    {
        for (model, list) in per_model {
            current.insert(model.clone(), keep(list, known));
        }
    }
}
