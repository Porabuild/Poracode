//! Antigravity's ACP quirks.

use serde_json::json;

use super::acp_steering::SteeringProfile;
use super::mcp_delivery::McpAssumption;

/// `agy` from 1.5 folds a second plain prompt into the running turn. An older
/// one refuses it, and the refused text becomes the next prompt.
pub(super) const STEERING: SteeringProfile = SteeringProfile {
    offered: |init| {
        init.agent_info
            .as_ref()
            .is_some_and(|agent| agent.name == "Antigravity ACP Server")
    },
    request_meta: || json!({}),
};

/// Antigravity connects HTTP MCP servers without advertising it.
pub(super) const MCP: McpAssumption = McpAssumption {
    http: true,
    stdio_may_fail: false,
};
