//! Apply the model first: switching models can replace the effort ladder and default.
use super::ProviderSessionConfig;
use super::acp_config_options::FastBinding;
use serde_json::Value;

/// Some agents expose several selects in a category. Bind those by exact id.
#[derive(Clone, Copy)]
pub(super) struct Controls {
    pub(super) normalize: fn(&str) -> &str,
    pub(super) ids: Option<(&'static str, &'static str, &'static str)>,
}

impl Controls {
    pub(super) fn by_category(normalize: fn(&str) -> &str) -> Self {
        Self {
            normalize,
            ids: None,
        }
    }
}

#[derive(Debug)]
pub(super) struct Selection {
    model: Option<String>,
    effort: Option<String>,
    fast: Option<bool>,
}

impl Selection {
    pub(super) fn from_session(config: &ProviderSessionConfig) -> Self {
        Self {
            model: config.model.clone(),
            effort: config.reasoning_effort.clone(),
            fast: config.extra["config"]["fast"].as_bool(),
        }
    }

    pub(super) fn from_config(config: &Value) -> Self {
        Self {
            model: config["model"].as_str().map(str::to_owned),
            effort: config["effort"]
                .as_str()
                .or_else(|| config["reasoningEffort"].as_str())
                .map(str::to_owned),
            fast: config["fast"].as_bool(),
        }
    }
}

/// The composer's picks beside model and effort.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(super) struct Toggles {
    thinking: Option<bool>,
    fast: Option<bool>,
    context: Option<String>,
}

impl Toggles {
    pub(super) fn of(config: &Value) -> Self {
        Self {
            thinking: config["thinking"].as_bool(),
            fast: config["fast"].as_bool(),
            context: config["contextSize"]
                .as_str()
                .filter(|size| !size.is_empty() && *size != "default")
                .map(str::to_owned),
        }
    }

    /// A turn's picks over those the session was launched with.
    pub(super) fn over(mut self, launch: &Self) -> Self {
        self.thinking = self.thinking.or(launch.thinking);
        self.fast = self.fast.or(launch.fast);
        self.context = self.context.or_else(|| launch.context.clone());
        self
    }
}

/// The value of `option` that stands for the pick, if it offers one.
fn toggle_value(
    role: &str,
    option: &Value,
    binding: Option<FastBinding>,
    toggles: &Toggles,
) -> Option<String> {
    let listed = |wanted: &str| super::acp::acp_select_value(option.get("options"), wanted);
    match role {
        "thinking" => {
            let (off, on) = super::acp_config_options::toggle_values(option)?;
            let value = if toggles.thinking? { on } else { off };
            value.as_str().map(str::to_owned)
        }
        "fast" => {
            let fast = toggles.fast?;
            match binding {
                Some(binding) => Some(
                    if fast {
                        binding.enabled
                    } else {
                        binding.disabled
                    }
                    .to_owned(),
                ),
                None => listed(if fast { "true" } else { "false" }),
            }
        }
        _ => listed(toggles.context.as_deref()?),
    }
}

/// Write the thinking, fast and context picks to the selects the agent offers
/// for them. A pick it offers nothing for is left alone. A refused one fails
/// only where `strict`; the turn otherwise runs with what the agent has.
pub(super) fn apply_toggles(
    options: &mut Option<Value>,
    binding: Option<FastBinding>,
    toggles: &Toggles,
    strict: bool,
    mut update: impl FnMut(&str, &str) -> Result<Value, String>,
) -> Result<(), String> {
    for role in ["thinking", "fast", "context"] {
        // Read again each time: a setter can replace the inventory.
        let Some(option) = super::acp_config_options::role_option(options.as_ref(), binding, role)
        else {
            continue;
        };
        let (Some(id), Some(value)) = (
            option["id"].as_str().map(str::to_owned),
            toggle_value(role, option, binding, toggles),
        ) else {
            continue;
        };
        if option["currentValue"] == value.as_str() {
            continue;
        }
        let refused = match update(&id, &value) {
            Ok(mut reply) if reply["configOptions"].is_array() => {
                *options = Some(reply["configOptions"].take());
                let kept = options
                    .as_ref()
                    .and_then(Value::as_array)
                    .into_iter()
                    .flatten()
                    .any(|option| {
                        option["id"] == id.as_str() && option["currentValue"] != value.as_str()
                    });
                kept.then(|| format!("The agent did not confirm the requested {role} selection"))
            }
            Ok(_) => None,
            Err(error) => Some(error),
        };
        if let Some(error) = refused {
            if strict {
                return Err(error);
            }
            eprintln!("[acp] {role} selection not applied: {error}");
        }
    }
    Ok(())
}

/// The model to request once the fast toggle is applied. A sibling the agent
/// does not list is not requested.
pub(super) fn fast_variant(
    variant: Option<fn(&str, Option<bool>) -> String>,
    model: &str,
    fast: Option<bool>,
    options: Option<&Value>,
) -> String {
    let Some(variant) = variant else {
        return model.to_owned();
    };
    let wire = variant(model, fast);
    let listed = options
        .and_then(Value::as_array)
        .and_then(|items| items.iter().find(|o| o["category"] == "model"))
        .and_then(|option| option["options"].as_array())
        .filter(|values| !values.is_empty());
    match listed {
        Some(values) if !values.iter().any(|v| v["value"] == wire.as_str()) => model.to_owned(),
        _ => wire,
    }
}

fn control<'a>(
    options: &'a Option<Value>,
    category: &str,
    ids: Option<(&str, &str, &str)>,
) -> Result<&'a Value, String> {
    options
        .as_ref()
        .and_then(Value::as_array)
        .and_then(|items| {
            items.iter().find(|o| match ids {
                Some((model, effort, fast)) => {
                    o["id"]
                        == match category {
                            "model" => model,
                            "thought_level" => effort,
                            _ => fast,
                        }
                }
                None => o["category"] == category,
            })
        })
        .ok_or_else(|| format!("Agent did not advertise ACP {category} selection"))
}

pub(super) fn apply(
    options: &mut Option<Value>,
    controls: Controls,
    active: &mut Selection,
    current: Option<&Selection>,
    mut update: impl FnMut(&str, &str) -> Result<Value, String>,
) -> Result<(), String> {
    if let Some(turn) = current {
        if turn.model.is_some() && turn.model != active.model {
            active.model.clone_from(&turn.model);
            active.effort = None;
            active.fast = None;
        }
        if turn.effort.is_some() {
            active.effort.clone_from(&turn.effort);
        }
        if turn.fast.is_some() {
            active.fast = turn.fast;
        }
    }
    let model = active.model.as_deref();
    let effort = active.effort.as_deref();
    let mut expected_model = None;
    let fast = controls
        .ids
        .and(active.fast)
        .map(|enabled| if enabled { "true" } else { "false" });
    // Every pick is tried; the first that could not be made is reported.
    let mut outcome = Ok(());
    for (category, requested) in [("model", model), ("thought_level", effort), ("fast", fast)] {
        let Some(requested) = requested.filter(|v| !v.is_empty()) else {
            continue;
        };
        match select(options, controls, category, requested, &mut update) {
            Ok(value) if category == "model" => expected_model = value,
            Ok(_) => {}
            Err(error) => outcome = outcome.and(Err(error)),
        }
    }
    if let Some(expected) = expected_model
        && control(options, "model", controls.ids)?["currentValue"] != expected
    {
        outcome = outcome.and(Err("Agent changed models during effort selection".into()));
    }
    outcome
}

/// Makes one pick and returns the value the agent now holds for it, or `None`
/// where there is nothing to pick.
fn select(
    options: &mut Option<Value>,
    controls: Controls,
    category: &str,
    requested: &str,
    update: &mut impl FnMut(&str, &str) -> Result<Value, String>,
) -> Result<Option<String>, String> {
    let option = match control(options, category, controls.ids) {
        Err(_) if category == "fast" && requested == "false" => return Ok(None),
        result => result?,
    };
    let id = option["id"].as_str().ok_or("Missing ACP control id")?;
    let mut values = Vec::new();
    super::acp_modes::option_values(&option["options"], &mut values);
    if category == "fast"
        && (option["type"] != "select"
            || values.len() != 2
            || !values.iter().any(|v| v == "true")
            || !values.iter().any(|v| v == "false"))
    {
        if requested == "false" {
            return Ok(None);
        }
        return Err("Agent did not advertise a two-state ACP fast selector".into());
    }
    let mut matches = values.iter().map(String::as_str).filter(|v| {
        if category == "model" {
            (controls.normalize)(v) == requested
        } else {
            *v == requested
        }
    });
    let value = matches
        .next()
        .ok_or_else(|| format!("Agent does not support selected ACP {category}"))?
        .to_owned();
    if matches.next().is_some() {
        return Err(format!("Ambiguous ACP {category} selection"));
    }
    if option["currentValue"] != value {
        *options = Some(update(id, &value)?);
        if control(options, category, controls.ids)?["currentValue"] != value {
            return Err(format!("Agent did not confirm ACP {category} selection"));
        }
    }
    Ok(Some(value))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn model_switch_replaces_effort_before_explicit_none() -> Result<(), String> {
        let model = |id: &str| json!({"category":"model","id":"m","currentValue":id,"options":[{"value":"flash@a"}]});
        let effort = |level: &str| json!({"category":"thought_level","id":"reasoning_effort","currentValue":level,"options":[{"value":"none"},{"value":"max"}]});
        let mut initial = Selection::from_config(&json!({"model":"flash","effort":"max"}));
        let turn = Selection::from_config(&json!({"effort":"none"}));
        let mut options = Some(json!([model("old")]));
        let mut calls = Vec::new();
        apply(
            &mut options,
            Controls::by_category(|s| s.split('@').next().unwrap_or(s)),
            &mut initial,
            Some(&turn),
            |id, v| {
                calls.push((id.to_owned(), v.to_owned()));
                Ok(json!([
                    model("flash@a"),
                    effort(if id == "m" { "max" } else { v })
                ]))
            },
        )?;
        assert_eq!(
            calls,
            [
                ("m".into(), "flash@a".into()),
                ("reasoning_effort".into(), "none".into())
            ]
        );
        apply(
            &mut options,
            Controls::by_category(|s| s.split('@').next().unwrap_or(s)),
            &mut initial,
            None,
            |_, _| Err("redundant update".into()),
        )
    }

    #[test]
    fn a_rejected_or_missing_effort_is_reported() {
        let mut config = Selection::from_config(&json!({"effort":"none"}));
        let unchanged = json!([{"category":"thought_level","id":"r","currentValue":"max","options":[{"value":"none"}]}]);
        assert!(
            apply(
                &mut Some(unchanged.clone()),
                Controls::by_category(|s| s),
                &mut config,
                None,
                |_, _| Ok(unchanged.clone())
            )
            .is_err()
        );
        assert!(
            apply(
                &mut None,
                Controls::by_category(|s| s),
                &mut config,
                None,
                |_, _| Ok(Value::Null)
            )
            .is_err()
        );
    }
}
