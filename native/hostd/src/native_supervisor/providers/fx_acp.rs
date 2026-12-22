//! fx's ACP mode mapping.

use super::acp_modes::{ModeProfile, Posture, has_native, offered};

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
