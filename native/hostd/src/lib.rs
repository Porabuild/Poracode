//! Poracode host daemon (`poracode-hostd`): the Rust standalone host
//! control-plane foundation. One process owns a host data root at a time
//! (exclusive SQLite owner lease, `ownership`), verifies and records the
//! native helpers it was configured with (`helpers`), and serves loopback
//! operational HTTP endpoints (`http`).

pub mod auth;
pub mod db;
pub mod events;
pub mod helpers;
pub mod http;
pub mod ownership;
pub mod static_web;
pub mod ws;

use serde_json::{Value, json};

/// Helper name reported on the wire.
pub const HELPER_NAME: &str = "poracode-hostd";

/// Helper version reported on the wire.
pub const HELPER_VERSION: &str = env!("CARGO_PKG_VERSION");

/// Wire protocol version reported on the wire.
pub const PROTOCOL_VERSION: u64 = 1;

/// Remote-v3 environment descriptor protocol version
/// (`/.well-known/poracode/environment`); mirrors
/// `PORACODE_REMOTE_PROTOCOL_VERSION` in `src/shared/remote/protocol/core.ts`.
pub const REMOTE_PROTOCOL_VERSION: u64 = 17;

/// Capabilities reported in the `--hello` handshake, in wire order.
pub const CAPABILITIES: [&str; 10] = [
    "owner-lease-v1",
    "data-fence-v1",
    "http-ops-v1",
    "helper-supervisor-v1",
    "embedded-hostdb-v1",
    "remote-http-v1",
    "remote-ws-v1",
    "static-web-v1",
    "remote-env-v1",
    "remote-ws-replay-v1",
];

/// Node-style platform name (`darwin` | `linux` | `win32`).
pub fn platform_name() -> &'static str {
    match std::env::consts::OS {
        "macos" => "darwin",
        "windows" => "win32",
        other => other,
    }
}

/// Node-style architecture name (`x64` | `arm64`).
pub fn arch_name() -> &'static str {
    match std::env::consts::ARCH {
        "x86_64" => "x64",
        "aarch64" => "arm64",
        other => other,
    }
}

/// The exact `--hello` handshake payload.
pub fn hello_json() -> Value {
    json!({
        "helper": HELPER_NAME,
        "helperVersion": HELPER_VERSION,
        "protocolVersion": PROTOCOL_VERSION,
        "platform": platform_name(),
        "arch": arch_name(),
        "capabilities": CAPABILITIES,
    })
}

/// The `--hello` handshake as a single JSON line.
pub fn hello_line() -> String {
    hello_json().to_string()
}
