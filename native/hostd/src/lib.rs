//! Poracode host daemon (`poracode-hostd`): the Rust standalone host
//! control-plane foundation. One process owns a host data root at a time
//! (exclusive SQLite owner lease, `ownership`), verifies and records the
//! native helpers it was configured with (`helpers`), and serves loopback
//! operational HTTP endpoints (`http`).

pub mod auth;
pub mod db;
pub mod events;
pub mod framed_ipc;
pub mod helpers;
pub mod http;
pub mod ownership;
pub mod static_web;
pub mod supervisor_bridge;
pub mod ws;

use poracode_hello::Hello;
use serde_json::{Value, json};

/// Helper name reported on the wire.
pub const HELPER_NAME: &str = "poracode-hostd";

/// Helper version reported on the wire.
pub const HELPER_VERSION: &str = env!("CARGO_PKG_VERSION");

/// Wire protocol version reported on the wire.
pub const PROTOCOL_VERSION: u32 = 1;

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

/// The shared hello contract for this host daemon.
pub fn hello_contract() -> Hello<'static> {
    Hello {
        helper_version: HELPER_VERSION,
        protocol_version: PROTOCOL_VERSION,
    }
}

/// The exact `--hello` handshake payload.
pub fn hello_json() -> Value {
    let hello = hello_contract();
    json!({
        "helper": HELPER_NAME,
        "helperVersion": hello.helper_version,
        "protocolVersion": hello.protocol_version,
        "platform": platform_name(),
        "arch": arch_name(),
        "capabilities": CAPABILITIES,
    })
}

/// The `--hello` handshake as a single JSON line.
pub fn hello_line() -> String {
    hello_json().to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hello_contract_matches_the_wire_handshake() {
        let hello = hello_contract();
        assert_eq!(hello.helper_version, HELPER_VERSION);
        assert!(hello.supports_protocol(PROTOCOL_VERSION));
        assert!(!hello.supports_protocol(PROTOCOL_VERSION + 1));
        let payload = hello_json();
        assert_eq!(
            payload["helperVersion"].as_str(),
            Some(HELPER_VERSION),
            "{payload}"
        );
        assert_eq!(
            payload["protocolVersion"].as_u64(),
            Some(u64::from(PROTOCOL_VERSION)),
            "{payload}"
        );
    }
}
