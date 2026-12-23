//! Which agent, model and settings a selection names, from the ranked roster.

use serde_json::{Map, Value, json};

use super::{Target, flag, supported, text};
use crate::settings_authority::normalize_crossagent_tags;

/// The options of one fallback.
const FALLBACK_OPTIONS: &[&str] = &["provider", "model", "runtimeVariant", "reasoning", "fast"];

/// A selection resolved against the roster.
pub(super) struct Chosen<'a> {
    pub(super) target: Target,
    pub(super) provider_label: String,
    pub(super) model_label: String,
    /// The provider's preferred ranked entry.
    pub(super) preferred: &'a Value,
}

fn label(value: &Value, fallback: &str) -> String {
    value.as_str().unwrap_or(fallback).to_owned()
}

pub(super) fn runtime_variant(options: &Map<String, Value>) -> Result<Option<&str>, String> {
    match options.get("runtimeVariant") {
        None => Ok(None),
        Some(value) => value
            .as_str()
            .filter(|value| !value.trim().is_empty() && value.len() <= 64)
            .map(Some)
            .ok_or_else(|| "runtimeVariant must be a non-empty runtime id".to_owned()),
    }
}

/// The models a provider's runtime offers, when it is not the default one the
/// ranking already lists.
pub(super) fn runtime_models<'a>(
    catalog: &'a Value,
    provider: &str,
    runtime: &str,
) -> Option<&'a Vec<Value>> {
    catalog["catalog"][provider]["runtimes"][runtime]["models"].as_array()
}

pub(super) fn default_runtime<'a>(catalog: &'a Value, provider: &str) -> Option<&'a str> {
    catalog["catalog"][provider]["defaultRuntime"].as_str()
}

/// The roster entry for a selection, filling what it leaves open with the
/// provider's preferred model and settings.
pub(super) fn select<'a>(
    options: &Map<String, Value>,
    catalog: &'a Value,
) -> Result<Chosen<'a>, String> {
    let ranked = catalog["ranked"]
        .as_array()
        .ok_or("Crossagents catalog is unavailable.")?;
    let provider = match text(options, "provider")? {
        Some(provider) => provider,
        None => ranked
            .first()
            .and_then(|entry| entry["provider"].as_str())
            .ok_or("No provider is available for delegation.")?,
    };
    let preferred = ranked
        .iter()
        .find(|entry| entry["provider"] == provider)
        .ok_or_else(|| format!("Provider {provider} is unavailable for delegation."))?;
    let model = text(options, "model")?;
    let effort = text(options, "reasoning")?;
    let fast = flag(options, "fast")?;
    let requested = runtime_variant(options)?;
    let default = default_runtime(catalog, provider);
    let pinned = preferred["override"]["runtimeVariant"].as_str();
    let variant = requested.or(pinned).or(default);
    let unavailable = |model: &str| format!("Model {model} is unavailable for {provider}.");
    let (model_id, model_label, effort, fast) = match variant.filter(|v| Some(*v) != default) {
        Some(variant) => {
            let models = runtime_models(catalog, provider, variant)
                .ok_or_else(|| format!("Runtime {variant} is unavailable for {provider}."))?;
            let routed = preferred["model"]["id"]
                .as_str()
                .filter(|_| pinned == Some(variant));
            let find = |id: &str| models.iter().find(|choice| choice["value"] == id);
            let choice = match model {
                Some(model) => find(model).ok_or_else(|| unavailable(model))?,
                None => routed
                    .and_then(find)
                    .or_else(|| models.first())
                    .ok_or_else(|| unavailable("default"))?,
            };
            let id = choice["value"]
                .as_str()
                .ok_or("Crossagents catalog is unavailable.")?;
            let same = routed == Some(id);
            (
                id.to_owned(),
                label(&choice["label"], id),
                effort
                    .or_else(|| preferred["reasoning"].as_str().filter(|_| same))
                    .or_else(|| choice["defaultEffort"].as_str())
                    .map(str::to_owned),
                fast.or_else(|| preferred["fast"].as_bool().filter(|_| same))
                    .or(Some(false)),
            )
        }
        None => {
            let entry = ranked
                .iter()
                .find(|entry| {
                    entry["provider"] == provider && model.is_none_or(|m| entry["model"]["id"] == m)
                })
                .ok_or_else(|| unavailable(model.unwrap_or_default()))?;
            let id = entry["model"]["id"]
                .as_str()
                .ok_or("Crossagents catalog is unavailable.")?;
            (
                id.to_owned(),
                label(&entry["model"]["label"], id),
                effort
                    .or_else(|| entry["reasoning"].as_str())
                    .map(str::to_owned),
                fast.or_else(|| entry["fast"].as_bool()),
            )
        }
    };
    Ok(Chosen {
        target: Target {
            provider: provider.to_owned(),
            model: model_id,
            effort,
            fast,
            context_size: None,
            runtime_variant: variant.map(str::to_owned),
        },
        provider_label: label(&preferred["label"], provider),
        model_label,
        preferred,
    })
}

/// The pinned route behind a preferred selection, when the chosen agent is the
/// one it names. Its fallbacks and retry mode then apply too.
pub(super) fn route<'a>(chosen: &Chosen<'a>, catalog: &Value) -> Option<&'a Value> {
    let pinned = chosen.preferred.get("override")?;
    let target = &chosen.target;
    let variant = pinned["runtimeVariant"]
        .as_str()
        .or_else(|| default_runtime(catalog, &target.provider));
    let same = pinned["agentKind"] == target.provider.as_str()
        && variant == target.runtime_variant.as_deref()
        && pinned["modelId"]
            .as_str()
            .is_none_or(|model| model == target.model)
        && pinned["effort"]
            .as_str()
            .is_none_or(|effort| Some(effort) == target.effort.as_deref())
        && pinned["fast"]
            .as_bool()
            .is_none_or(|fast| Some(fast) == target.fast);
    same.then_some(pinned)
}

/// A saved route's fallbacks, as a call would write them.
pub(super) fn route_fallbacks(route: &Value) -> Vec<Value> {
    route["fallbacks"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|saved| {
            let mut fallback = json!({"provider": saved["agentKind"]});
            for (from, to) in [
                ("modelId", "model"),
                ("runtimeVariant", "runtimeVariant"),
                ("effort", "reasoning"),
                ("fast", "fast"),
            ] {
                if let Some(value) = saved.get(from) {
                    fallback[to] = value.clone();
                }
            }
            fallback
        })
        .collect()
}

/// The fallbacks a call or route lists, in order.
pub(super) fn fallbacks(list: &Value, catalog: &Value, max: usize) -> Result<Vec<Target>, String> {
    let list = list
        .as_array()
        .filter(|list| list.len() <= max)
        .ok_or_else(|| format!("fallbacks takes up to {max} entries."))?;
    list.iter()
        .enumerate()
        .map(|(index, fallback)| {
            let fallback = fallback
                .as_object()
                .filter(|fallback| fallback.contains_key("provider"))
                .ok_or("Each fallback names a provider.")?;
            supported(fallback, &[FALLBACK_OPTIONS])?;
            select(fallback, catalog)
                .map(|chosen| chosen.target)
                .map_err(|error| format!("fallbacks[{index}]: {error}"))
        })
        .collect()
}

/// Task tags, normalized the way saved routes and usage are.
pub(crate) fn tags(options: &Map<String, Value>) -> Result<Vec<String>, String> {
    match options.get("tags") {
        None => Ok(Vec::new()),
        Some(value) => {
            if !value
                .as_array()
                .is_some_and(|list| list.iter().all(Value::is_string))
            {
                return Err("tags must be an array of strings.".into());
            }
            Ok(normalize_crossagent_tags(Some(value)))
        }
    }
}
