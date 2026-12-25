//! Which of a crew role's configured agents the roster can run.

use serde_json::{Map, Value};

use super::Target;
use super::selection::{default_runtime, has_effort, has_fast, model_of, surface};
use crate::native_supervisor::crossagent_crew::{Crew, Role, Selection};

/// How many reasoning values a refusal lists.
const SHOWN_EFFORTS: usize = 4;

/// A role's options the roster can run now, by their configured position.
pub(super) fn role_targets(
    options: &Map<String, Value>,
    catalog: &Value,
    crew: &Crew,
    role: &Role,
) -> Result<Vec<(usize, Target)>, String> {
    let chosen = &role.selection;
    let differs = |key: &str, own: Option<Value>| {
        options
            .get(key)
            .is_some_and(|value| Some(value) != own.as_ref())
    };
    if differs("provider", Some(chosen.provider.as_str().into()))
        || differs("model", Some(chosen.model.as_str().into()))
        || differs(
            "runtimeVariant",
            chosen.runtime_variant.as_deref().map(Value::from),
        )
        || differs("reasoning", chosen.effort.as_deref().map(Value::from))
        || differs("fast", chosen.fast.map(Value::from))
    {
        return Err(format!(
            "role={} sets provider, model, reasoning, Fast and context length; omit them.",
            role.id
        ));
    }
    if options.contains_key("fallbacks") {
        return Err(format!(
            "role={} uses the role's own fallbacks; omit fallbacks.",
            role.id
        ));
    }
    let mut available = Vec::new();
    let mut failures = Vec::new();
    for (index, option) in role.options().enumerate() {
        let default = default_runtime(catalog, &option.provider);
        let variant = option.runtime_variant.as_deref().or(default);
        match unavailable_reason(catalog, option, variant) {
            Some(reason) => {
                failures.push(format!("{}/{}: {reason}", option.provider, option.model))
            }
            None => available.push((
                index,
                Target {
                    provider: option.provider.clone(),
                    model: option.model.clone(),
                    effort: option.effort.clone(),
                    fast: option.fast,
                    // A member's context length applies only where the model offers it.
                    context_size: option
                        .context_size
                        .clone()
                        .filter(|size| offers_context_size(catalog, option, variant, size)),
                    runtime_variant: variant.map(str::to_owned),
                },
            )),
        }
    }
    if available.is_empty() {
        let suffix = if crew.crew_only {
            ""
        } else {
            " Crew first: you may spawn without a role."
        };
        return Err(format!(
            "Role {} has no available agent right now ({}/{} and its fallbacks are unavailable).{suffix} Options: {}.",
            role.label,
            chosen.provider,
            chosen.model,
            failures.join("; ")
        ));
    }
    Ok(available)
}

fn offers_context_size(
    catalog: &Value,
    option: &Selection,
    variant: Option<&str>,
    size: &str,
) -> bool {
    surface(catalog, &option.provider, variant)
        .and_then(|models| model_of(models, &option.model))
        .and_then(|choice| choice["contextSizes"].as_array())
        .is_some_and(|sizes| sizes.iter().any(|offered| offered == size))
}

/// Why the roster cannot run a role option as configured.
fn unavailable_reason(
    catalog: &Value,
    option: &Selection,
    variant: Option<&str>,
) -> Option<String> {
    let provider = &option.provider;
    if catalog["catalog"][provider].is_null() {
        return Some("provider unavailable".into());
    }
    let Some(models) = surface(catalog, provider, variant) else {
        return Some("runtime unavailable".into());
    };
    let Some(choice) = model_of(models, &option.model) else {
        return Some("model unavailable".into());
    };
    if let Some(effort) = option.effort.as_deref()
        && !has_effort(choice, effort)
    {
        let values: Vec<&str> = choice["efforts"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .collect();
        let supported = match values.len() {
            0 => "no reasoning controls".to_owned(),
            count if count > SHOWN_EFFORTS => format!(
                "supported: {}, +{} more",
                values[..SHOWN_EFFORTS].join(", "),
                count - SHOWN_EFFORTS
            ),
            _ => format!("supported: {}", values.join(", ")),
        };
        return Some(format!(
            "reasoning \"{effort}\" is not supported ({supported})"
        ));
    }
    (option.fast == Some(true) && !has_fast(choice)).then(|| "Fast unavailable".to_owned())
}
