//! The context windows a user keeps for Claude's long-context models, like
//! `claudeContextSizeCapabilities`.

use serde_json::{Map, Value, json};

use super::claude::{claude_context_managed_model_id, is_external_long_context_model};
use crate::native_supervisor::context_windows::{label_for, saved};

/// The window a model starts with while the user keeps it.
const PREFERRED: &str = "400k";

/// Replaces the choices of every model whose long context is configurable.
/// Claude's own models start at the preferred window, another provider's at
/// its widest, which it ran at before narrower ones could be chosen.
pub(super) fn apply(capabilities: &mut Value, agent_settings: &Value) {
    // Claude's auto-compact window takes 100k to 1M tokens.
    let Some(windows) = saved(agent_settings, |tokens| {
        (100_000..=1_000_000).contains(&tokens)
    }) else {
        return;
    };
    let Some(per_model) = capabilities["modelContextSizes"].as_object().cloned() else {
        return;
    };
    let widest_first: Vec<&str> = windows.iter().rev().map(|(_, id)| id.as_str()).collect();
    let mut preferred_first: Vec<&str> = windows.iter().map(|(_, id)| id.as_str()).collect();
    preferred_first.sort_by_key(|id| *id != PREFERRED);

    let offered = capabilities["contextSizes"].clone();
    let mut choices: Vec<Value> = preferred_first.iter().map(|id| option(id)).collect();
    keep(&mut choices, option("200k"));
    let mut sizes = Map::new();
    for (model, list) in per_model {
        let has = |size: &str| {
            list.as_array()
                .is_some_and(|list| list.iter().any(|entry| entry == size))
        };
        if has("1m") && has(PREFERRED) {
            let external = claude_context_managed_model_id(&model).is_none()
                && is_external_long_context_model(&model);
            let ids = if external {
                &widest_first
            } else {
                &preferred_first
            };
            sizes.insert(model, json!(ids));
        } else {
            for size in list.as_array().into_iter().flatten() {
                let known = offered
                    .as_array()
                    .into_iter()
                    .flatten()
                    .find(|entry| entry["id"] == *size);
                if let Some(known) = known {
                    keep(&mut choices, known.clone());
                }
            }
            sizes.insert(model, list);
        }
    }
    capabilities["contextSizes"] = Value::Array(choices);
    capabilities["modelContextSizes"] = Value::Object(sizes);
}

fn option(id: &str) -> Value {
    json!({ "id": id, "label": label_for(id) })
}

/// Adds a choice, or takes its newer label where it is already listed.
fn keep(choices: &mut Vec<Value>, next: Value) {
    match choices.iter_mut().find(|known| known["id"] == next["id"]) {
        Some(known) => *known = next,
        None => choices.push(next),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn probed() -> Value {
        json!({
            "contextSizes": [
                {"id": "1m", "label": "1M"},
                {"id": "400k", "label": "400k"},
                {"id": "200k", "label": "200k"},
            ],
            "modelContextSizes": {
                "claude-opus-5": ["400k", "1m"],
                "claude-haiku": ["200k"],
                "glm-5[1m]": ["400k", "1m"],
            },
        })
    }

    #[test]
    fn saved_windows_replace_the_long_context_choices() {
        let mut capabilities = probed();
        apply(
            &mut capabilities,
            &json!({"contextWindows": r#"["300k","400k","1m","50k"]"#}),
        );
        assert_eq!(
            capabilities["modelContextSizes"],
            json!({
                "claude-opus-5": ["400k", "300k", "1m"],
                "claude-haiku": ["200k"],
                "glm-5[1m]": ["1m", "400k", "300k"],
            })
        );
        assert_eq!(
            capabilities["contextSizes"],
            json!([
                {"id": "400k", "label": "400k"},
                {"id": "300k", "label": "300k"},
                {"id": "1m", "label": "1M"},
                {"id": "200k", "label": "200k"},
            ])
        );
    }

    #[test]
    fn nothing_saved_or_no_windows_offered_changes_nothing() {
        let mut capabilities = probed();
        apply(&mut capabilities, &json!({}));
        assert_eq!(capabilities, probed());

        let mut local = json!({"models": []});
        apply(&mut local, &json!({"contextWindows": r#"["300k"]"#}));
        assert_eq!(local, json!({"models": []}));
    }
}
