//! Which agent, model and settings a selection names, from the ranked roster.

use std::collections::HashSet;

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

pub(super) fn default_runtime<'a>(catalog: &'a Value, provider: &str) -> Option<&'a str> {
    catalog["catalog"][provider]["defaultRuntime"].as_str()
}

/// The models a provider offers on `runtime`, the default one when unset.
pub(super) fn surface<'a>(
    catalog: &'a Value,
    provider: &str,
    runtime: Option<&str>,
) -> Option<&'a Vec<Value>> {
    let entry = &catalog["catalog"][provider];
    match runtime.filter(|runtime| Some(*runtime) != entry["defaultRuntime"].as_str()) {
        Some(runtime) => entry["runtimes"][runtime]["models"].as_array(),
        None => entry["models"].as_array(),
    }
}

pub(super) fn model_of<'a>(models: &'a [Value], id: &str) -> Option<&'a Value> {
    models.iter().find(|choice| choice["value"] == id)
}

pub(super) fn has_effort(choice: &Value, effort: &str) -> bool {
    choice["efforts"]
        .as_array()
        .is_some_and(|list| list.iter().any(|value| value == effort))
}

pub(super) fn has_fast(choice: &Value) -> bool {
    choice["fast"] == true
}

/// What a call asks of a provider.
struct Wanted<'a> {
    model: Option<&'a str>,
    effort: Option<&'a str>,
    fast: Option<bool>,
    variant: Option<&'a str>,
}

impl<'a> Wanted<'a> {
    fn parse(options: &'a Map<String, Value>) -> Result<Self, String> {
        Ok(Self {
            model: text(options, "model")?,
            effort: text(options, "reasoning")?,
            fast: flag(options, "fast")?,
            variant: runtime_variant(options)?,
        })
    }

    /// Why `choice` cannot run with the asked settings.
    fn refusal(&self, choice: &Value, model: &str) -> Option<String> {
        if let Some(effort) = self.effort.filter(|effort| !has_effort(choice, effort)) {
            return Some(format!("Unsupported reasoning for {model}: {effort}"));
        }
        (self.fast == Some(true) && !has_fast(choice)).then(|| {
            choice["fastDisabledReason"].as_str().map_or_else(
                || format!("Fast is not supported by {model}"),
                str::to_owned,
            )
        })
    }
}

/// A provider in the ranking, with the runtime a selection lands on.
struct Provider<'a> {
    id: &'a str,
    /// Its first ranked entry.
    preferred: &'a Value,
    variant: Option<&'a str>,
}

impl<'a> Provider<'a> {
    fn new(
        catalog: &'a Value,
        preferred: &'a Value,
        id: &'a str,
        requested: Option<&'a str>,
    ) -> Self {
        let pinned = preferred["override"]["runtimeVariant"].as_str();
        Self {
            id,
            preferred,
            variant: requested.or(pinned).or(default_runtime(catalog, id)),
        }
    }

    /// The preferred model, when it was ranked for this runtime.
    fn preferred_model(&self, catalog: &Value) -> Option<&'a str> {
        let ranked_for = self.preferred["override"]["runtimeVariant"]
            .as_str()
            .or_else(|| default_runtime(catalog, self.id));
        self.preferred["model"]["id"]
            .as_str()
            .filter(|_| self.variant == ranked_for)
    }

    /// The selection of `choice`, filling in what the call leaves open.
    fn chosen(
        &self,
        wanted: &Wanted<'_>,
        catalog: &'a Value,
        choice: &'a Value,
    ) -> Option<Chosen<'a>> {
        let id = choice["value"].as_str()?;
        let default = self
            .variant
            .is_none_or(|variant| Some(variant) == default_runtime(catalog, self.id));
        // What ranking settled on for this model, if it ranked this runtime.
        let ranked = if default {
            catalog["ranked"].as_array().and_then(|ranked| {
                ranked
                    .iter()
                    .find(|entry| entry["provider"] == self.id && entry["model"]["id"] == id)
            })
        } else {
            (self.preferred["override"]["runtimeVariant"].as_str() == self.variant
                && self.preferred["model"]["id"] == id)
                .then_some(self.preferred)
        };
        let effort = wanted
            .effort
            .or_else(|| {
                ranked
                    .and_then(|entry| entry["reasoning"].as_str())
                    .filter(|effort| has_effort(choice, effort))
            })
            .or_else(|| choice["defaultEffort"].as_str());
        let fast = wanted
            .fast
            .or_else(|| {
                ranked
                    .and_then(|entry| entry["fast"].as_bool())
                    .filter(|fast| !fast || has_fast(choice))
            })
            .or(Some(false));
        Some(Chosen {
            target: Target {
                provider: self.id.to_owned(),
                model: id.to_owned(),
                effort: effort.map(str::to_owned),
                fast,
                context_size: None,
                runtime_variant: self.variant.map(str::to_owned),
            },
            provider_label: label(&self.preferred["label"], self.id),
            model_label: label(&choice["label"], id),
            preferred: self.preferred,
        })
    }

    /// What this provider serves of a request, its preferred model first.
    fn serve(&self, wanted: &Wanted<'_>, catalog: &'a Value) -> Option<Chosen<'a>> {
        let models = surface(catalog, self.id, self.variant)?;
        let accepts = |choice: &&Value| wanted.refusal(choice, "").is_none();
        let choice = match wanted.model {
            Some(model) => model_of(models, model).filter(accepts),
            None => self
                .preferred_model(catalog)
                .and_then(|model| model_of(models, model))
                .into_iter()
                .chain(models)
                .find(accepts),
        }?;
        self.chosen(wanted, catalog, choice)
    }
}

fn ranked_entries(catalog: &Value) -> Result<&Vec<Value>, String> {
    catalog["ranked"]
        .as_array()
        .ok_or_else(|| "Crossagents catalog is unavailable.".to_owned())
}

/// The first provider in ranked order, or the named one, that can serve the
/// call, filling what it leaves open with its preferred model and settings.
pub(super) fn select<'a>(
    options: &'a Map<String, Value>,
    catalog: &'a Value,
) -> Result<Chosen<'a>, String> {
    let ranked = ranked_entries(catalog)?;
    let named = text(options, "provider")?;
    let wanted = Wanted::parse(options)?;
    let mut tried = HashSet::new();
    for entry in ranked {
        let Some(id) = entry["provider"].as_str() else {
            continue;
        };
        if named.is_some_and(|named| named != id) || !tried.insert(id) {
            continue;
        }
        let provider = Provider::new(catalog, entry, id, wanted.variant);
        if let Some(chosen) = provider.serve(&wanted, catalog) {
            return Ok(chosen);
        }
    }
    Err(match named {
        Some(named) if !tried.contains(named) => {
            format!("Provider {named} is unavailable for delegation.")
        }
        Some(named) => {
            format!("Provider or requested selection is not currently available: {named}")
        }
        None => "No available Crossagents provider supports the requested selection".to_owned(),
    })
}

/// A fallback runs on exactly the provider it names, and is refused with the
/// setting that provider cannot serve.
fn fallback_target(options: &Map<String, Value>, catalog: &Value) -> Result<Target, String> {
    let ranked = ranked_entries(catalog)?;
    let id = text(options, "provider")?.ok_or("Each fallback names a provider.")?;
    let wanted = Wanted::parse(options)?;
    let preferred = ranked
        .iter()
        .find(|entry| entry["provider"] == id)
        .ok_or_else(|| format!("Provider {id} is unavailable for delegation."))?;
    // A saved pin steers the preferred selection only, not a fallback.
    let provider = Provider {
        id,
        preferred,
        variant: wanted.variant.or_else(|| default_runtime(catalog, id)),
    };
    let models = surface(catalog, id, provider.variant).ok_or_else(|| {
        format!(
            "Runtime {} is unavailable for {id}",
            provider.variant.unwrap_or_default()
        )
    })?;
    let choice = match wanted.model {
        Some(model) => model_of(models, model).ok_or_else(|| format!("Unknown model: {model}"))?,
        None => provider
            .preferred_model(catalog)
            .and_then(|model| model_of(models, model))
            .or_else(|| models.first())
            .ok_or_else(|| format!("Provider {id} has no available models"))?,
    };
    let model = choice["value"].as_str().unwrap_or_default();
    if let Some(refusal) = wanted.refusal(choice, model) {
        return Err(refusal);
    }
    provider
        .chosen(&wanted, catalog, choice)
        .map(|chosen| chosen.target)
        .ok_or_else(|| "Crossagents catalog is unavailable.".to_owned())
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
            fallback_target(fallback, catalog)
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
