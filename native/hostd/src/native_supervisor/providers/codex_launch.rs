//! Codex command-line overrides shared by chat and terminal launches.

use serde_json::Value;

/// First stable release with the `agents.*` keys. An older CLI reads an
/// unknown `agents.<key>` as a role table and exits while loading its config.
const AGENTS_CONFIG_MIN_VERSION: (u32, u32, u32) = (0, 145, 0);

const MAX_SUBAGENTS_LIMIT: u32 = 64;

/// First release with the goals feature flag.
const GOALS_MIN_VERSION: (u32, u32, u32) = (0, 130, 0);

/// Whether a terminal launch can enable goals. A native CLI whose version
/// cannot be read is taken to be current; one in a distribution is not.
pub(crate) fn codex_supports_goals(version: Option<&str>, wsl: bool) -> bool {
    use crate::native_supervisor::detection::binary::parse_semver_triplet;

    match version.and_then(parse_semver_triplet) {
        Some(version) => version >= GOALS_MIN_VERSION,
        None => !wsl,
    }
}

/// Whether `version` is known to accept the `agents.*` keys. A prerelease of
/// the first release may predate them.
fn accepts_agents_config(version: &str) -> bool {
    use crate::native_supervisor::detection::binary::parse_semver_triplet;

    parse_semver_triplet(version).is_some_and(|parsed| {
        parsed > AGENTS_CONFIG_MIN_VERSION
            || parsed == AGENTS_CONFIG_MIN_VERSION && !version.contains('-')
    })
}

/// A value is interpolated into a TOML override that some launch paths re-parse
/// through a shell, so it starts with a letter and cannot read as a scalar.
fn setting<'a>(settings: &'a Value, key: &str, punctuation: &str) -> Option<&'a str> {
    let value = settings[key].as_str()?.trim();
    let word = value
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || punctuation.contains(c));
    (word
        && value.starts_with(|c: char| c.is_ascii_alphabetic())
        && !matches!(value, "true" | "false" | "inf" | "nan"))
    .then_some(value)
}

/// An effort is a lowercase word.
fn effort<'a>(settings: &'a Value, key: &str) -> Option<&'a str> {
    setting(settings, key, "_-").filter(|value| !value.contains(|c: char| c.is_ascii_uppercase()))
}

/// `-c` overrides for the configured sub-agent and plan-mode defaults
/// (`agentSettings.codex`). `cli_version` is only asked when a sub-agent key is
/// configured; an unknown version gets none of those.
pub(crate) fn codex_agent_setting_args(
    settings: &Value,
    cli_version: &dyn Fn() -> Option<String>,
) -> Vec<String> {
    let mut agents = Vec::new();
    if let Some(model) = setting(settings, "subagentModel", "._:/-") {
        agents.push(format!("agents.default_subagent_model=\"{model}\""));
    }
    if let Some(effort) = effort(settings, "subagentReasoningEffort") {
        agents.push(format!(
            "agents.default_subagent_reasoning_effort=\"{effort}\""
        ));
    }
    let max = settings["maxSubagents"]
        .as_str()
        .map(str::trim)
        .filter(|raw| !raw.is_empty() && raw.bytes().all(|b| b.is_ascii_digit()))
        .and_then(|raw| raw.parse::<u32>().ok())
        .filter(|max| (1..=MAX_SUBAGENTS_LIMIT).contains(max));
    if let Some(max) = max {
        agents.push(format!("agents.max_concurrent_threads_per_session={max}"));
    }
    if !agents.is_empty() && !cli_version().is_some_and(|version| accepts_agents_config(&version)) {
        agents.clear();
    }
    if let Some(effort) = effort(settings, "planModeReasoningEffort") {
        agents.push(format!("plan_mode_reasoning_effort=\"{effort}\""));
    }
    agents
        .into_iter()
        .flat_map(|value| ["-c".to_owned(), value])
        .collect()
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    fn version(value: &'static str) -> impl Fn() -> Option<String> {
        move || Some(value.to_owned())
    }

    #[test]
    fn configured_defaults_become_config_overrides() {
        let settings = json!({
            "subagentModel": " gpt-5.4-mini ", "subagentReasoningEffort": "low",
            "maxSubagents": "4", "planModeReasoningEffort": "high",
        });
        assert_eq!(
            codex_agent_setting_args(&settings, &version("0.145.0")),
            [
                "-c",
                "agents.default_subagent_model=\"gpt-5.4-mini\"",
                "-c",
                "agents.default_subagent_reasoning_effort=\"low\"",
                "-c",
                "agents.max_concurrent_threads_per_session=4",
                "-c",
                "plan_mode_reasoning_effort=\"high\"",
            ]
        );
    }

    #[test]
    fn sub_agent_keys_need_a_known_new_enough_cli() {
        let settings = json!({"subagentModel":"gpt-5.4", "planModeReasoningEffort":"high"});
        let plan_only = ["-c", "plan_mode_reasoning_effort=\"high\""];
        for old in ["0.144.9", "0.145.0-alpha.2"] {
            assert_eq!(
                codex_agent_setting_args(&settings, &version(old)),
                plan_only
            );
        }
        assert_eq!(codex_agent_setting_args(&settings, &|| None), plan_only);
        assert_eq!(
            codex_agent_setting_args(&settings, &version("0.167.0")).len(),
            4
        );
    }

    #[test]
    fn unusable_values_are_left_out_without_asking_the_cli() {
        let settings = json!({
            "subagentModel": "a\"b", "subagentReasoningEffort": "true",
            "maxSubagents": "65", "planModeReasoningEffort": "1",
        });
        let probed = std::cell::Cell::new(false);
        let probe = || {
            probed.set(true);
            None
        };
        assert!(codex_agent_setting_args(&settings, &probe).is_empty());
        assert!(codex_agent_setting_args(&Value::Null, &probe).is_empty());
        assert!(!probed.get());
    }
}
