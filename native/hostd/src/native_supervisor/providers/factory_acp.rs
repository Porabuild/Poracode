//! Factory Droid's ACP quirks.

use serde_json::json;

use super::acp_steering::SteeringProfile;
use super::mcp_delivery::McpAssumption;

/// Droid from 1.30 folds a marked prompt into the running turn.
pub(super) const STEERING: SteeringProfile = SteeringProfile {
    accepts_non_text: false,
    replies_in_new_message: false,
    offered: |init| init.agent_capabilities.meta["factory"]["promptWhileRunning"] == true,
    wire: super::acp_steering::SteeringWire::Prompt(|| json!({"factory":{"delivery":"steer"}})),
};

/// Droid before 1.30 connects HTTP MCP servers without advertising it.
pub(super) const MCP: McpAssumption = McpAssumption {
    http: true,
    stdio_may_fail: false,
};
