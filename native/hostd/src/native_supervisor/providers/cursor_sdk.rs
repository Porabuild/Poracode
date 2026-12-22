//! What the Cursor SDK sidecar is given to sign in.

use super::SidecarAccount;

pub(super) const ACCOUNT: SidecarAccount = SidecarAccount {
    key_env: "CURSOR_API_KEY",
    key_settings: &["grok", "grok-sdk", "cursor"],
};
