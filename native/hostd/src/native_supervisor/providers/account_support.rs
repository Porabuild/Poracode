//! Each provider's account operations. Shared account code asks these tables
//! and names no provider itself. Profiles (`name:profile`) are separate
//! accounts with their own support, so kinds match exactly.

use serde_json::Value;

use super::{fx_account, opencode_account};
use crate::native_supervisor::agent_cli::AgentTarget;

/// Lists the upstream accounts a provider has signed in, after signing out
/// `remove` if given. Providers change their own stores; the host edits no
/// sign-in file.
pub(crate) type ManageCredentials =
    fn(target: &AgentTarget, remove: Option<&str>) -> Result<Vec<Value>, String>;

const CREDENTIALS: &[(&str, ManageCredentials)] = &[
    ("fx", fx_account::manage_credentials),
    ("opencode", opencode_account::manage_credentials),
];

pub(crate) fn credential_support(agent_kind: &str) -> Option<ManageCredentials> {
    CREDENTIALS
        .iter()
        .find(|(kind, _)| *kind == agent_kind)
        .map(|&(_, manage)| manage)
}
