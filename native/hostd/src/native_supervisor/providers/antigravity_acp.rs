//! Antigravity's ACP quirks.

use super::mcp_delivery::McpAssumption;

/// Antigravity connects HTTP MCP servers without advertising it.
pub(super) const MCP: McpAssumption = McpAssumption {
    http: true,
    stdio_may_fail: false,
};
