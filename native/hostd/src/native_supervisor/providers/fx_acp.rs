//! fx's ACP settings, modes, steering and approvals.

use serde_json::{Value, json};

use super::acp_modes::{ModeProfile, Posture, has_native, offered};
use super::acp_selection::Controls;
use super::acp_steering::SteeringProfile;

// The provider picker is also in the model category. Ultrafast is a separate purchase.
pub(super) const CONTROLS: Controls = Controls {
    normalize: |id| id,
    ids: Some(("model", "effort", "fast")),
};

/// Groups a flat `vendor/model` list per vendor, in first-seen order.
fn by_vendor(values: &[Value]) -> Option<Vec<Value>> {
    let mut groups: Vec<(&str, Vec<Value>)> = Vec::new();
    for value in values {
        let (vendor, _) = value["value"].as_str()?.split_once('/')?;
        match groups.iter_mut().find(|(known, _)| *known == vendor) {
            Some((_, listed)) => listed.push(value.clone()),
            None => groups.push((vendor, vec![value.clone()])),
        }
    }
    let group = |(vendor, listed)| json!({"group":vendor, "name":vendor, "options":listed});
    Some(groups.into_iter().map(group).collect())
}

/// fx lists a `provider` select in the model category ahead of the model, which
/// would be read as the model control; switching stays in `fx provider`. The
/// model list also repeats ids as labels and names the vendor only in the id.
pub(super) fn config_options(options: &mut Value) {
    let Some(options) = options.as_array_mut() else {
        return;
    };
    options.retain(|option| option["id"] != "provider");
    for option in options {
        if option["id"] != "model" || option["type"] != "select" {
            continue;
        }
        let Some(values) = option["options"].as_array_mut() else {
            continue;
        };
        for value in values.iter_mut() {
            if value["value"].is_string()
                && value["name"] == value["value"]
                && let Some(fields) = value.as_object_mut()
            {
                fields.remove("name");
            }
        }
        if let Some(groups) = by_vendor(values).filter(|groups| !groups.is_empty()) {
            *values = groups;
        }
    }
}

/// fx titles every file approval `file_mutation`. Name its tool and the path
/// instead, the way it titles shell approvals.
pub(super) fn file_approval_title(request: &mut Value) {
    let Some(call) = request
        .get_mut("toolCall")
        .filter(|call| call["title"] == "file_mutation")
    else {
        return;
    };
    let Some(path) = call["rawInput"]["path"]
        .as_str()
        .filter(|path| !path.trim().is_empty())
    else {
        return;
    };
    let tool = call["name"]
        .as_str()
        .map(str::trim)
        .filter(|name| !name.is_empty())
        .unwrap_or("file_mutation");
    call["title"] = json!(format!("{tool} {path}"));
}

pub(super) fn permission(policy: Option<&str>) -> &'static str {
    match policy {
        None | Some("bypassPermissions" | "yolo" | "never" | "dontAsk" | "full-access") => {
            "full-access"
        }
        Some("ask") => "ask",
        Some(_) => "auto",
    }
}

pub(super) const STEERING: SteeringProfile = SteeringProfile {
    accepts_non_text: false,
    replies_in_new_message: true,
    offered: |init| init.agent_capabilities.meta["fx"]["steering"] == true,
    wire: super::acp_steering::SteeringWire::Prompt(|| json!({"fx":{"steer":true}})),
};

/// fx defaults to full access; `code` is its older name for that mode.
fn mode(posture: &Posture<'_>, available: &[String]) -> Option<String> {
    let candidates: &[&str] = match permission(posture.policy) {
        "full-access" => &["full-access", "code"],
        "ask" => &["ask"],
        _ => &["auto"],
    };
    offered(available, candidates)
}

pub(super) const MODES: ModeProfile = ModeProfile {
    resolve: mode,
    host_approves: |posture, available| {
        posture.is_full_bypass()
            && mode(posture, available).is_none()
            && !has_native(posture, available)
    },
};

#[cfg(test)]
mod tests {
    use super::*;
    use crate::native_supervisor::providers::acp_selection::{Selection, apply};

    #[test]
    fn current_skill_roots_and_usage_match_the_cli() -> Result<(), String> {
        use super::super::{acp_profiles, acp_usage::PromptUsage, skill_support::skill_support};
        let skills = skill_support("fx").ok_or("missing fx skills")?;
        assert_eq!(
            skills
                .roots
                .iter()
                .filter_map(|root| root.project)
                .collect::<Vec<_>>(),
            [".fx/skills", ".agents/skills"]
        );
        assert_eq!(skills.roots[0].global_env, Some(("FX_HOME", "skills")));
        assert!(acp_profiles::usage("fx") == PromptUsage::PerCall);
        Ok(())
    }

    #[test]
    fn the_provider_select_is_dropped_and_models_are_grouped_by_vendor() {
        let model = |values: Value| {
            let mut options = json!([
                {"id":"provider","category":"model","type":"select","options":[{"value":"gateway"}]},
                {"id":"model","category":"model","type":"select","options":values},
                {"id":"mode","category":"mode","type":"select","options":[{"value":"ask"}]},
            ]);
            config_options(&mut options);
            assert_eq!(options.as_array().map(Vec::len), Some(2));
            assert_eq!(options[1]["id"], "mode");
            options[0]["options"].take()
        };
        assert_eq!(
            model(json!([
                {"value":"anthropic/sonnet","name":"anthropic/sonnet"},
                {"value":"spacexai/grok","name":"spacexai/grok"},
                {"value":"anthropic/opus","name":"Opus"},
            ])),
            json!([
                {"group":"anthropic","name":"anthropic","options":[
                    {"value":"anthropic/sonnet"},{"value":"anthropic/opus","name":"Opus"}]},
                {"group":"spacexai","name":"spacexai","options":[{"value":"spacexai/grok"}]},
            ])
        );
        // One value without a vendor keeps the list flat.
        assert_eq!(
            model(json!([{"value":"auto","name":"auto"},{"value":"spacexai/grok"}])),
            json!([{"value":"auto"},{"value":"spacexai/grok"}])
        );
        assert_eq!(model(json!([])), json!([]));
        let grouped = json!([{"group":"a","name":"a","options":[{"value":"a/b"}]}]);
        assert_eq!(model(grouped.clone()), grouped);
    }

    #[test]
    fn file_approvals_name_the_tool_and_path() {
        let titled = |call: Value| {
            let mut request = json!({"toolCall":call});
            file_approval_title(&mut request);
            request["toolCall"]["title"].take()
        };
        let file = |name: Value, input: Value| json!({"title":"file_mutation","name":name,"rawInput":input});
        assert_eq!(
            titled(file(json!("edit_file"), json!({"path":"src/a.ts"}))),
            "edit_file src/a.ts"
        );
        assert_eq!(
            titled(file(Value::Null, json!({"path":"a.ts"}))),
            "file_mutation a.ts"
        );
        assert_eq!(
            titled(file(json!("edit_file"), json!({"old_string":"a"}))),
            "file_mutation"
        );
        assert_eq!(
            titled(json!({"title":"shell.run pwd","rawInput":{"path":"a"}})),
            "shell.run pwd"
        );
    }

    #[test]
    fn fast_and_model_do_not_select_ultrafast_or_provider() -> Result<(), String> {
        let options = |model: &str, fast: &str| {
            json!([
                {"category":"model","id":"provider","currentValue":"gateway","options":[{"value":"vendor/m"}]},
                {"category":"model","id":"model","currentValue":model,"options":[{"group":"vendor","options":[{"value":"vendor/m"}]}]},
                {"id":"ultrafast","currentValue":"false","options":[{"value":"true"}]},
                {"type":"select","id":"fast","currentValue":fast,"options":[{"value":"true"},{"value":"false"}]}
            ])
        };
        let mut active = Selection::from_config(&json!({"model":"vendor/m","fast":true}));
        let mut calls = Vec::new();
        let mut inventory = Some(options("old", "false"));
        apply(&mut inventory, CONTROLS, &mut active, None, |id, value| {
            calls.push((id.to_owned(), value.to_owned()));
            Ok(options(
                "vendor/m",
                if id == "fast" { value } else { "false" },
            ))
        })?;
        assert_eq!(
            calls,
            [
                ("model".into(), "vendor/m".into()),
                ("fast".into(), "true".into())
            ]
        );
        let mut unsupported = options("vendor/m", "false");
        unsupported[3]["options"] = json!([{"value":"true"},{"value":"false"},{"value":"ultra"}]);
        assert!(
            apply(
                &mut Some(unsupported),
                CONTROLS,
                &mut active,
                None,
                |_, _| unreachable!()
            )
            .is_err()
        );
        let mut without_fast = options("vendor/m", "false");
        without_fast[3]["id"] = json!("other");
        assert!(
            apply(
                &mut Some(without_fast.clone()),
                CONTROLS,
                &mut active,
                None,
                |_, _| unreachable!()
            )
            .is_err()
        );
        let disabled = Selection::from_config(&json!({"fast":false}));
        apply(
            &mut Some(without_fast),
            CONTROLS,
            &mut active,
            Some(&disabled),
            |_, _| unreachable!(),
        )
    }
}
