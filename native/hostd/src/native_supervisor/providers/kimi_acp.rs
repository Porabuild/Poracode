//! Kimi's ACP mode mapping.

use super::acp_modes::{ModeProfile, Posture, standard_mode};
use super::mcp_delivery::McpAssumption;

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
