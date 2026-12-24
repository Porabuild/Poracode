//! Folding what an ACP agent reports about its own settings into the thread's
//! config, so the composer shows it and the next turn does not undo it.

use serde_json::Map;

use super::super::detection::capabilities::canonicalize_effort_id;
use super::*;

/// What a session needs to read the agent's controls in the thread's terms.
#[derive(Clone, Copy)]
pub(super) struct ConfigBindings {
    pub(super) fast: Option<acp_config_options::FastBinding>,
    /// Absent where the advertised values are not the thread's model ids.
    pub(super) model: Option<fn(&str) -> &str>,
}

/// The thread config after the agent switched to `mode_id`.
pub(super) fn apply_mode(config: &mut Map<String, Value>, mode_id: &str, available: &[String]) {
    let policy = config
        .get("approvalPolicy")
        .and_then(Value::as_str)
        .map(str::to_owned);
    let name = acp_modes::base_name(mode_id);
    let (mode, approval) = match name.to_ascii_lowercase().as_str() {
        "plan" | "architect" => ("plan", None),
        "autoedit" => ("agent", Some("auto_edit".to_owned())),
        "autopilot" if policy.as_deref() == Some("autopilot") => {
            ("agent", Some("autopilot".to_owned()))
        }
        "autopilot" | "yolo" => ("agent", Some("never".to_owned())),
        "agent" | "default" | "code" => {
            // An agent without a mode for the bypass reports its ordinary
            // one, while the host keeps approving for it.
            let posture = acp_modes::Posture {
                policy: policy.as_deref(),
                ..Default::default()
            };
            let host_bypass =
                posture.is_full_bypass() && !acp_modes::has_native(&posture, available);
            let reset = policy.is_some() && !host_bypass;
            ("agent", reset.then(|| "default".to_owned()))
        }
        _ => ("agent", Some(name.to_owned())),
    };
    config.insert("mode".to_owned(), json!(mode));
    if let Some(approval) = approval {
        config.insert("approvalPolicy".to_owned(), json!(approval));
    }
}

/// The controls that feed a composer field, as `role -> (option, value)`.
fn by_role(options: Option<&Value>, bindings: ConfigBindings) -> Vec<(String, &Value, Value)> {
    let described = acp_config_options::inventory(options, bindings.fast).unwrap_or_default();
    let raw = options.and_then(Value::as_array);
    described
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|descriptor| {
            let role = descriptor["role"].as_str()?;
            let option = raw?
                .iter()
                .find(|option| option["id"] == descriptor["id"])?;
            Some((role.to_owned(), option, option["currentValue"].clone()))
        })
        .collect()
}

/// Apply the controls whose value the agent changed from `before`. Returns
/// whether there were any.
pub(super) fn changed_controls(
    before: Option<&Value>,
    after: Option<&Value>,
    bindings: ConfigBindings,
) -> impl Fn(&mut Map<String, Value>, &[String]) + use<> {
    let previous = by_role(before, bindings);
    let changed: Vec<(String, Value)> = by_role(after, bindings)
        .into_iter()
        .filter(|(role, _, value)| {
            !previous
                .iter()
                .any(|(other, _, old)| other == role && old == value)
        })
        .filter_map(|(role, option, value)| {
            let text = value.as_str().filter(|text| !text.is_empty());
            let value = match role.as_str() {
                "mode" | "context" => json!(text?),
                "model" => json!(bindings.model?(text?)),
                "effort" => json!(canonicalize_effort_id(text?)),
                "thinking" => {
                    let (off, on) = acp_config_options::toggle_values(option)?;
                    json!(match &value {
                        value if value == on => true,
                        value if value == off => false,
                        _ => return None,
                    })
                }
                "fast" => {
                    let (off, on) = bindings
                        .fast
                        .map_or(("false", "true"), |b| (b.disabled, b.enabled));
                    json!(match text? {
                        text if text.eq_ignore_ascii_case(on) => true,
                        text if text.eq_ignore_ascii_case(off) => false,
                        _ => return None,
                    })
                }
                _ => return None,
            };
            Some((role, value))
        })
        .collect();
    move |config, available| {
        for (role, value) in &changed {
            let key = match role.as_str() {
                "mode" => {
                    apply_mode(config, value.as_str().unwrap_or_default(), available);
                    continue;
                }
                "context" => "contextSize",
                other => other,
            };
            config.insert(key.to_owned(), value.clone());
        }
    }
}
