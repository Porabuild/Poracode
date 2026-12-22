//! Command Code's ACP mode mapping.

use super::acp_modes::{ModeProfile, Posture, has_native, offered};

fn mode(posture: &Posture<'_>, available: &[String]) -> Option<String> {
    let wanted = match posture.policy {
        _ if posture.plan => "plan",
        Some("auto_edit") => "auto-accept",
        Some("never" | "yolo") => "bypass",
        Some(policy) => policy,
        None => "default",
    };
    offered(available, &[wanted])
}

pub(super) const MODES: ModeProfile = ModeProfile {
    resolve: mode,
    host_approves: |posture, available| {
        posture.is_full_bypass()
            && mode(posture, available).is_none()
            && !has_native(posture, available)
    },
};
