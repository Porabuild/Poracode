//! Self-hostable Poracode relay.
//!
//! A Poracode server dials `GET /host` and registers a server id over one
//! framed WebSocket control socket; devices reach it at `/s/<serverId>/…`.
//! The relay forwards visitor HTTP and WebSocket traffic to the registered
//! host using the protocol in `src/shared/remote/relayProtocol.ts` and
//! `src/shared/remote/relayBinaryFrame.ts`:
//!
//! - Host → relay: `register`, `res`, `req-error`, `res-open`, `res-chunk`,
//!   `res-end`, `ws-data`, `ws-close`.
//! - Relay → host: `registered`, `req`, `req-cancel`, `ws-open`, `ws-data`,
//!   `ws-close`.
//! - Binary `ws-data` payloads travel as binary control-socket messages with
//!   the protocol-3 envelope (kind byte, big-endian id length, id, payload).
//!
//! The relay is a trusted hop: application authentication stays with the host.
//! Registration is authenticated against a durable `serverId` secret binding so
//! another process cannot hijack an offline server id.
//!
//! Only `std` and `serde_json` are used; WebSocket framing and base64/SHA-1 for
//! the upgrade handshake are implemented here, mirroring `native/hostd/src/ws.rs`.

mod base64;
mod forward;
mod http;
mod ids;
mod limits;
mod protocol;
mod server;
mod ws;

pub use limits::{
    DEFAULT_HOST_REGISTRATION_TIMEOUT_MS, DEFAULT_MAX_BODY_BYTES, DEFAULT_REQUEST_TIMEOUT_MS,
    DEFAULT_SECRET_BINDING_TTL_MS, DEFAULT_WEBSOCKET_HEARTBEAT_INTERVAL_MS,
};
pub use protocol::{PROTOCOL_VERSION, RELAY_WS_PAYLOAD_TOO_LARGE_REASON};
pub use server::{Relay, RelayConfig, RelayHandle};

/// `--hello` handshake consumed by `scripts/lib/native-helper-prepare.mjs`.
pub fn hello_json() -> String {
    serde_json::json!({
        "helper": "poracode-relay",
        "helperVersion": env!("CARGO_PKG_VERSION"),
        "protocolVersion": PROTOCOL_VERSION,
        "platform": platform(),
        "arch": arch(),
    })
    .to_string()
}

fn platform() -> &'static str {
    match std::env::consts::OS {
        "windows" => "win32",
        "macos" => "darwin",
        other => other,
    }
}

fn arch() -> &'static str {
    match std::env::consts::ARCH {
        "x86_64" => "x64",
        "aarch64" => "arm64",
        other => other,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hello_identifies_the_relay_and_protocol() {
        let hello: serde_json::Value = serde_json::from_str(&hello_json()).unwrap_or_default();
        assert_eq!(hello["helper"], "poracode-relay");
        assert_eq!(hello["helperVersion"], env!("CARGO_PKG_VERSION"));
        assert_eq!(hello["protocolVersion"], PROTOCOL_VERSION);
        assert_eq!(hello["platform"], platform());
        assert_eq!(hello["arch"], arch());
    }
}
