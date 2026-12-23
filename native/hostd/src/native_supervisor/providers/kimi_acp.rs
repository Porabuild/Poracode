//! Kimi's ACP mode mapping.

use serde_json::Value;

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

/// Kimi streams a call's arguments as JSON text in its content instead of
/// `rawInput`.
pub(super) fn arguments_from_content(call: &mut Value) {
    if !call["rawInput"].is_null()
        || matches!(call["status"].as_str(), Some("completed" | "failed"))
    {
        return;
    }
    let Some(content) = call["content"].as_array() else {
        return;
    };
    let text: Vec<&str> = content
        .iter()
        .filter(|entry| entry["type"] == "content")
        .filter_map(|entry| entry["content"]["text"].as_str())
        .collect();
    // Partial fragments do not parse; the finished object does.
    if let Ok(Value::Object(arguments)) = serde_json::from_str(text.join("\n").trim()) {
        call["rawInput"] = Value::Object(arguments);
    }
}
