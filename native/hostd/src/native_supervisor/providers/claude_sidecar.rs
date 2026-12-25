//! What Claude's SDK sidecar can do beyond the shared sidecar lane.

use super::SidecarSupport;

pub(super) const PROVIDER: &str = "claude";

pub(super) const SUPPORT: SidecarSupport = SidecarSupport {
    documents: true,
    wsl_mcp: true,
    context_steers: true,
    slash_commands: &[
        "compact", "clear", "cost", "context", "goal", "model", "status", "help", "memory",
    ],
    bare_slash_commands: &[],
};
