//! `list_agents` and `get_agent`, answered from the ranked roster.

use serde_json::{Map, Value, json};

use crate::native_supervisor::crossagent_crew::model_tier;
use crate::native_supervisor::crossagent_spawn::UNAVAILABLE_PROVIDER_GUIDANCE;

fn providers(snapshot: &Value) -> Result<Vec<Value>, String> {
    let ranked = snapshot["ranked"]
        .as_array()
        .ok_or("Crossagents catalog is unavailable.")?;
    let mut providers: Vec<Value> = Vec::new();
    for entry in ranked {
        let Some(id) = entry["provider"].as_str() else {
            continue;
        };
        if providers.iter().any(|provider| provider["id"] == id) {
            continue;
        }
        let Some(model) = entry["model"]["id"].as_str() else {
            continue;
        };
        let count = ranked
            .iter()
            .filter(|other| other["provider"] == id)
            .count();
        let mut provider = json!({
            "id":id,"label":entry["label"],"execution":entry["execution"],
            "defaultModel":model,"modelCount":count,"rank":entry["rank"],
            "preferenceSource":entry["source"],"usageCount":entry["usageCount"],
            "preferredModel":model,"preferredFast":entry["fast"],
            "matchedTags":entry.get("matchedTags").cloned().unwrap_or_else(|| json!([])),
            "learnedTags":entry["learnedTags"]
        });
        if let Some(reasoning) = entry.get("reasoning") {
            provider["preferredReasoning"] = reasoning.clone();
        }
        let catalog = &snapshot["catalog"][id];
        if let Some(runtime) = catalog.get("defaultRuntime") {
            provider["defaultRuntimeVariant"] = runtime.clone();
        }
        if let Some(runtimes) = catalog["runtimes"].as_object()
            && !runtimes.is_empty()
        {
            provider["runtimeVariants"] = json!(runtimes.keys().collect::<Vec<_>>());
        }
        providers.push(provider);
    }
    Ok(providers)
}

/// A catalog model with the settings it accepts.
fn model(choice: &Value) -> Value {
    let text = |key: &str| choice[key].as_str().unwrap_or_default();
    let tier = model_tier(&format!("{} {}", text("value"), text("label")));
    let mut model = json!({"value":choice["value"],"label":choice["label"],"tier":tier});
    let mut reasoning =
        json!({"values":choice.get("efforts").cloned().unwrap_or_else(|| json!([]))});
    if let Some(default) = choice.get("defaultEffort") {
        reasoning["default"] = default.clone();
    }
    model["reasoning"] = reasoning;
    if choice["fast"] == true {
        model["fast"] = json!({"available":true});
    } else if let Some(reason) = choice.get("fastDisabledReason") {
        model["fast"] = json!({"available":false,"disabledReason":reason});
    }
    model
}

pub(super) fn list_agents(snapshot: &Value) -> Result<Value, String> {
    providers(snapshot).map(Value::Array)
}

pub(super) fn get_agent(args: &Value, snapshot: &Value) -> Result<Value, String> {
    let id = args["id"]
        .as_str()
        .filter(|id| !id.is_empty())
        .ok_or("id is required")?;
    let filter = match args.get("model") {
        None => None,
        Some(value) => Some(
            value
                .as_str()
                .filter(|model| !model.trim().is_empty())
                .ok_or("model must be a non-empty model value")?,
        ),
    };
    let variant = match args.get("runtimeVariant") {
        None => None,
        Some(value) => Some(
            value
                .as_str()
                .filter(|variant| !variant.trim().is_empty() && variant.len() <= 64)
                .ok_or("runtimeVariant must be a non-empty runtime id")?,
        ),
    };
    let providers = providers(snapshot)?;
    let provider = providers
        .iter()
        .find(|provider| provider["id"] == id)
        .ok_or_else(|| {
            format!(
                "Unknown provider id: {id}. It is not currently available in Crossagents (check list_agents). {UNAVAILABLE_PROVIDER_GUIDANCE}"
            )
        })?;
    let catalog = &snapshot["catalog"][id];
    let runtimes: Map<String, Value> = catalog["runtimes"]
        .as_object()
        .into_iter()
        .flatten()
        .filter(|(runtime, _)| variant.is_none_or(|variant| *runtime == variant))
        .map(|(runtime, surface)| (runtime.clone(), surface["models"].clone()))
        .collect();
    let choices = |list: &Value| -> Vec<Value> {
        list.as_array()
            .into_iter()
            .flatten()
            .filter(|choice| filter.is_none_or(|wanted| choice["value"] == wanted))
            .map(model)
            .collect()
    };
    let surface = match variant {
        Some(variant) if catalog["defaultRuntime"] != variant => runtimes
            .get(variant)
            .ok_or_else(|| format!("Runtime {variant} is unavailable for {id}"))?,
        _ => &catalog["models"],
    };
    let models = choices(surface);
    let variants: Map<String, Value> = runtimes
        .iter()
        .filter_map(|(runtime, list)| {
            let models = choices(list);
            (!models.is_empty()).then(|| (runtime.clone(), json!({"models":models})))
        })
        .collect();
    if models.is_empty() && variants.is_empty() {
        return Err(format!(
            "Unknown model value for {id}: {}",
            filter.unwrap_or_default()
        ));
    }
    let mut agent = json!({
        "provider":{"value":id,"label":provider["label"]},
        "execution":provider["execution"],
        "defaultModel":provider["defaultModel"],
        "models":models,
        "permissions":{"options":[{"value":"full-access","label":"Full access"}],"default":"full-access"},
    });
    if !variants.is_empty() {
        agent["runtimeVariants"] = Value::Object(variants);
    }
    if let Some(runtime) = catalog.get("defaultRuntime") {
        agent["defaultRuntimeVariant"] = runtime.clone();
    }
    let mut preference = json!({
        "rank":provider["rank"],"source":provider["preferenceSource"],
        "usageCount":provider["usageCount"],"model":provider["preferredModel"],
        "fast":provider["preferredFast"],"matchedTags":provider["matchedTags"],
        "learnedTags":provider["learnedTags"],
    });
    if let Some(reasoning) = provider.get("preferredReasoning") {
        preference["reasoning"] = reasoning.clone();
    }
    agent["preference"] = preference;
    Ok(agent)
}
