//! Kimi's ACP modes and mid-turn input.

use super::acp_modes::{ModeProfile, Posture, standard_mode};
use super::acp_steering::{SteeringProfile, SteeringWire};
use super::mcp_delivery::McpAssumption;

pub(super) const STEERING: SteeringProfile = SteeringProfile {
    offered: |init| init.meta["steering"]["supported"] == true,
    accepts_non_text: true,
    wire: SteeringWire::Extension {
        method: "_session/steering",
        requires_prompt: |reply| match reply["outcome"].as_str() {
            Some("injected") => Ok(false),
            Some("promptRequired") if reply["reason"] == "noRunningTurn" => Ok(true),
            _ => Err("unexpected Kimi steering acknowledgement"),
        },
    },
};

/// Full access is Kimi's auto mode, and Kimi's own requests always reach the
/// user.
pub(super) const MODES: ModeProfile = ModeProfile {
    resolve: |posture, available| {
        let posture = match posture.policy {
            Some("bypassPermissions") => Posture {
                policy: Some("auto"),
                ..*posture
            },
            _ => *posture,
        };
        standard_mode(&posture, available)
    },
    host_approves: |_, _| false,
};

/// Kimi rejects the standard stdio server shape, and ACP has no capability
/// flag that would say so (MoonshotAI/kimi-code#3069).
pub(super) const MCP: McpAssumption = McpAssumption {
    http: false,
    stdio_may_fail: true,
};

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn only_a_confirmed_idle_steer_requires_another_prompt() {
        let SteeringWire::Extension {
            requires_prompt, ..
        } = STEERING.wire
        else {
            unreachable!("Kimi steering uses a separate request")
        };
        assert_eq!(
            requires_prompt(&json!({"outcome":"promptRequired","reason":"noRunningTurn"})),
            Ok(true)
        );
        assert_eq!(requires_prompt(&json!({"outcome":"injected"})), Ok(false));
        assert!(requires_prompt(&json!({"outcome":"unknown"})).is_err());
    }
}
