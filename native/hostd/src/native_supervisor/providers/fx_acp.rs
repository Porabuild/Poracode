//! fx's ACP mode mapping.

use serde_json::json;

use super::acp_modes::{ModeProfile, Posture, has_native, offered};
use super::acp_selection::Controls;
use super::acp_steering::SteeringProfile;

// The provider picker is also in the model category. Ultrafast is a separate purchase.
pub(super) const CONTROLS: Controls = Controls {
    normalize: |id| id,
    ids: Some(("model", "effort", "fast")),
};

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
