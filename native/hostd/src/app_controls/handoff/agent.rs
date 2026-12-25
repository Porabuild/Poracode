//! What a detected agent offers on one presentation surface, resolved the way
//! the composer resolves it.

use serde_json::{Map, Value, json};

/// Keys a presentation override replaces as a whole: the base value does not
/// apply to the other surface.
const SURFACE_SCOPED: [&str; 13] = [
    "defaultEffort",
    "modelDefaultEfforts",
    "defaultHiddenModels",
    "contextSizes",
    "modelContextSizes",
    "defaultContextSize",
    "fastModels",
    "thinkingModels",
    "workflowModels",
    "workflowLabel",
    "subProviders",
    "modelSubProvider",
    "modelFamilies",
];

pub(super) fn supports_presentation(agent: &Value, mode: &str) -> bool {
    let capabilities = &agent["capabilities"];
    match capabilities["presentationModes"].as_array() {
        Some(modes) => modes.iter().any(|candidate| candidate == mode),
        None => capabilities["presentationMode"] == mode,
    }
}

pub(super) fn capabilities_for_presentation(capabilities: &Value, mode: &str) -> Value {
    let Some(own) = capabilities["presentationCapabilities"][mode].as_object() else {
        return capabilities.clone();
    };
    let mut merged: Map<String, Value> = capabilities.as_object().cloned().unwrap_or_default();
    merged.retain(|key, _| !SURFACE_SCOPED.contains(&key.as_str()));
    merged.extend(own.clone());
    for (key, empty) in [
        ("models", json!([])),
        ("efforts", json!([])),
        ("modelEfforts", json!({})),
    ] {
        merged.insert(key.to_owned(), own.get(key).cloned().unwrap_or(empty));
    }
    Value::Object(merged)
}

/// The capabilities of the runtime that owns a saved session.
pub(super) fn session_capabilities(agent: &Value, mode: &str, session: &Value) -> Value {
    match session_runtime(agent, mode, session) {
        Some(runtime) => runtime["capabilities"].clone(),
        None => capabilities_for_presentation(&agent["capabilities"], mode),
    }
}

fn session_runtime<'a>(agent: &'a Value, mode: &str, session: &Value) -> Option<&'a Value> {
    let variants = agent["runtimeVariants"].as_object()?;
    let routing = &agent["sessionRuntimeRouting"];
    let on_surface = |id: &str| {
        variants
            .get(id)
            .filter(|variant| variant["presentationMode"] == mode)
    };
    let fallback = routing["fallbackRuntime"].as_str();
    let session_id = session["providerSessionId"]
        .as_str()
        .filter(|id| !id.is_empty());
    let (Some(session_id), Some(prefixes)) = (session_id, routing["prefixes"].as_object()) else {
        let candidates: Vec<&Value> = variants
            .values()
            .filter(|variant| variant["presentationMode"] == mode)
            .collect();
        return match fallback.and_then(on_surface) {
            Some(preferred) if preferred["installed"] == true => Some(preferred),
            Some(preferred) => {
                let installed: Vec<_> = candidates
                    .iter()
                    .filter(|variant| variant["installed"] == true)
                    .collect();
                Some(match installed.as_slice() {
                    [only] => **only,
                    _ => preferred,
                })
            }
            None => match candidates.as_slice() {
                [only] => Some(*only),
                _ => None,
            },
        };
    };
    let matched = prefixes
        .iter()
        .filter(|(prefix, _)| session_id.starts_with(prefix.as_str()))
        .filter_map(|(prefix, runtime)| Some((prefix.len(), runtime.as_str()?)))
        .filter(|(_, runtime)| on_surface(runtime).is_some())
        .max_by_key(|(length, _)| *length)
        .map(|(_, runtime)| runtime);
    matched.or(fallback).and_then(on_surface)
}

/// The effort a context extraction runs with: the thread's own when the model
/// still offers it, else the model's default.
pub(super) fn extraction_effort(capabilities: &Value, model: &str, current: &str) -> String {
    let efforts: Vec<&str> = capabilities["modelEfforts"][model]
        .as_array()
        .or_else(|| capabilities["efforts"].as_array())
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .collect();
    let offered = |effort: &&str| efforts.contains(effort);
    Some(current)
        .filter(offered)
        .or_else(|| capabilities["defaultEffort"].as_str().filter(offered))
        .or_else(|| efforts.first().copied())
        .unwrap_or_default()
        .to_owned()
}
