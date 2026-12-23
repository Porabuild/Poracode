//! Messages sent to Devin while its turn runs.

use poracode_supervisor::devin_client::DevinTurnCompletion;

use super::acp_steering::{SteeredTurn, SteeringProfile};
use super::*;

/// Devin takes a plain `session/prompt` mid-turn, without a steering marker,
/// and answers both prompts when the turn ends.
const STEERING: SteeringProfile = SteeringProfile {
    offered: |init| {
        init.agent_capabilities.meta["cognition.ai/midTurnPrompts"].as_bool() == Some(true)
    },
    request_meta: || json!({}),
};

/// The steering profile, when the agent's `initialize` result offers it.
pub(super) fn devin_steering(init: &Value) -> Option<SteeringProfile> {
    serde_json::from_value::<InitializeResponse>(init.clone())
        .ok()
        .filter(|init| (STEERING.offered)(init))
        .map(|_| STEERING)
}

/// Devin receives a message as its text.
pub(super) fn devin_prompt_content(prompt: &str) -> Vec<ContentBlock> {
    vec![ContentBlock::Text {
        text: prompt.to_owned(),
    }]
}

pub(super) struct DevinTurn<'a, R, W> {
    pub(super) client: &'a mut DevinClient<R, W>,
    pub(super) session_id: &'a str,
    pub(super) on_event: &'a mut dyn FnMut(&DevinEvent),
}

impl<R: Read, W: Write> SteeredTurn for DevinTurn<'_, R, W> {
    type Reply = DevinTurnCompletion;
    type Error = DevinClientError;

    fn steer_reply(&mut self, steer_id: &str) -> Result<DevinTurnCompletion, DevinClientError> {
        self.client
            .session_prompt_reply(self.session_id, steer_id, self.on_event)
    }

    fn prompt(
        &mut self,
        content: &[ContentBlock],
    ) -> Result<DevinTurnCompletion, DevinClientError> {
        self.client
            .send_prompt_content(self.session_id, content, self.on_event, &mut || {})
    }

    fn not_taken() -> DevinClientError {
        DevinClientError::InvalidMessage("steer not taken".to_owned())
    }

    fn transport_lost(error: &DevinClientError) -> bool {
        matches!(error, DevinClientError::Io(_) | DevinClientError::Closed)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn devin_steers_only_when_it_advertises_mid_turn_prompts() {
        let offers = |init: Value| devin_steering(&init).map(|profile| (profile.request_meta)());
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
