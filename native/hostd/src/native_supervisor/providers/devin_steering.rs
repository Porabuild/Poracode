//! Messages sent to Devin while its turn runs.

use super::*;

/// Devin takes a plain `session/prompt` mid-turn, without a steering marker,
/// and answers both prompts when the turn ends.
pub(super) const STEERING: SteeringProfile = SteeringProfile {
    offered: |init| {
        init.agent_capabilities.meta["cognition.ai/midTurnPrompts"].as_bool() == Some(true)
    },
    wire: SteeringWire::Prompt(|| json!({})),
    accepts_non_text: false,
    replies_in_new_message: true,
};

/// The steering profile, when the agent's `initialize` result offers it.
pub(super) fn devin_steering(init: &Value) -> Option<SteeringProfile> {
    serde_json::from_value::<InitializeResponse>(init.clone())
        .ok()
        .filter(|init| (STEERING.offered)(init))
        .map(|_| STEERING)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn devin_steers_only_when_it_advertises_mid_turn_prompts() {
        let offers = |init: Value| {
            devin_steering(&init).and_then(|profile| match profile.wire {
                SteeringWire::Prompt(meta) => Some(meta()),
                SteeringWire::Extension { .. } => None,
            })
        };
        let with_meta = |meta: Value| json!({"protocolVersion":1,"agentCapabilities":{"loadSession":true,"_meta":meta}});
        assert_eq!(
            offers(with_meta(json!({"cognition.ai/midTurnPrompts":true}))),
            Some(json!({}))
        );
        for meta in [
            json!(null),
            json!(["cognition.ai/midTurnPrompts"]),
            json!("midTurnPrompts"),
            json!({"cognition.ai/midTurnPrompts":false}),
            json!({"cognition.ai/midTurnPrompts":"true"}),
            json!({"cognition.ai/midTurnPrompts":1}),
            json!({"cognition.ai/other":true}),
        ] {
            assert_eq!(offers(with_meta(meta.clone())), None, "{meta}");
        }
        // The flag counts only among the agent capabilities.
        assert_eq!(
            offers(json!({"protocolVersion":1,"_meta":{"cognition.ai/midTurnPrompts":true}})),
            None
        );
        assert_eq!(offers(json!(null)), None);
    }
}
