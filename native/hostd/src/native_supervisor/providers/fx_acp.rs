//! fx's ACP mode mapping.

use serde_json::json;

use super::acp_modes::{ModeProfile, Posture, has_native, offered};
use super::acp_steering::SteeringProfile;

pub(super) const STEERING: SteeringProfile = SteeringProfile {
    offered: |init| init.agent_capabilities.meta["fx"]["steering"] == true,
    request_meta: || json!({"fx":{"steer":true}}),
};

/// fx defaults to full access; `code` is its older name for that mode.
fn mode(posture: &Posture<'_>, available: &[String]) -> Option<String> {
    let candidates: &[&str] = match posture.policy {
        None | Some("bypassPermissions" | "yolo" | "never" | "dontAsk" | "full-access") => {
            &["full-access", "code"]
        }
        Some("ask") => &["ask"],
        Some(_) => &["auto"],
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
