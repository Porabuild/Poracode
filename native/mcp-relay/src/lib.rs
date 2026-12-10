//! Native Rust MCP launch helper (`poracode-mcp-relay`).
//!
//! Modes (selected by `PORACODE_MCP_*` environment envelopes):
//! - `PORACODE_MCP_HTTP_RELAY_CONFIG`: stdio↔HTTP host endpoint relay (`relay`)
//! - `PORACODE_MCP_FILTER_CONFIG*`: wire-level schema proxy (`schema_proxy`) and
//!   tool-filtering proxy (`filter_proxy`) for stdio, streamable-HTTP
//!   (`http:`/`https:`), and legacy SSE upstreams, including
//!   `isolateConnectionFailures: true`
//! - `PORACODE_MCP_STDIO_CONFIG`: zero-overhead `cwd`/`env` stdio launcher (`stdio_launcher`)
//! - `--probe`: one-shot MCP server probe (`probe`), stdin payload in,
//!   `McpProbeResult` JSON out
//!
//! This binary is the single source of truth for every spawned MCP
//! proxy/relay/filter/stdio helper. The supervisor requires `>= 0.3.0` and
//! fails closed (no JavaScript fallback) when it is missing or older.

pub mod config;
pub mod filter_proxy;
pub mod framing;
pub mod messages;
pub mod probe;
pub mod relay;
pub mod schema;
pub mod schema_proxy;
pub mod stdio_launcher;
#[cfg(windows)]
pub mod win_spawn;
