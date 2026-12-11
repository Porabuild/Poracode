//! Shared `--hello` handshake for the unified CLI.
//!
//! The payload keys are the ones `scripts/lib/native-helper-prepare.mjs`
//! consumes for every staged helper.

use poracode_hello::Hello;
use serde_json::{Value, json};

/// Helper name reported on the wire.
pub const HELPER_NAME: &str = "poracode-cli";
/// Helper version reported on the wire.
pub const HELPER_VERSION: &str = env!("CARGO_PKG_VERSION");
/// Wire protocol version reported on the wire.
pub const PROTOCOL_VERSION: u32 = 1;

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

/// The shared hello contract for this CLI.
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
    })
}

/// The `--hello` handshake as a single JSON line.
pub fn hello_line() -> String {
    hello_json().to_string()
}

/// The `version --json` payload for the binary itself.
pub fn version_json() -> Value {
    json!({
        "binary": HELPER_NAME,
        "version": HELPER_VERSION,
        "protocolVersion": PROTOCOL_VERSION,
        "platform": platform_name(),
        "arch": arch_name(),
    })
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
        assert_eq!(payload["helper"].as_str(), Some("poracode-cli"));
        assert_eq!(payload["helperVersion"].as_str(), Some(HELPER_VERSION));
        assert_eq!(
            payload["protocolVersion"].as_u64(),
            Some(u64::from(PROTOCOL_VERSION))
        );
        assert_eq!(payload["platform"].as_str(), Some(platform_name()));
        assert_eq!(payload["arch"].as_str(), Some(arch_name()));
    }

    #[test]
    fn hello_line_is_one_json_document() {
        let line = hello_line();
        assert!(!line.contains('\n'));
        let parsed: serde_json::Value = serde_json::from_str(&line).unwrap_or_default();
        assert_eq!(parsed["helper"], "poracode-cli");
    }

    #[test]
    fn version_json_reports_the_binary_identity() {
        let payload = version_json();
        assert_eq!(payload["binary"].as_str(), Some(HELPER_NAME));
        assert_eq!(payload["version"].as_str(), Some(HELPER_VERSION));
        assert_eq!(
            payload["protocolVersion"].as_u64(),
            Some(u64::from(PROTOCOL_VERSION))
        );
        assert_eq!(payload["platform"].as_str(), Some(platform_name()));
        assert_eq!(payload["arch"].as_str(), Some(arch_name()));
    }
}
