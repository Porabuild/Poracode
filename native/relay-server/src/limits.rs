//! Protocol limits, mirroring `src/shared/remote/relayProtocol.ts` and
//! `src/shared/remote/relayLimits.ts`.

use std::time::Duration;

/// Default cap on one tunneled HTTP body (request or response), in bytes.
pub const DEFAULT_MAX_BODY_BYTES: usize = 64 * 1024 * 1024;
/// Fixed envelope prefix: kind byte + 2-byte big-endian id length.
pub(crate) const BINARY_FRAME_HEADER_BYTES: usize = 3;
/// Channel-id bound the envelope's 2-byte length field can carry.
pub(crate) const BINARY_FRAME_MAX_CHANNEL_ID_BYTES: usize = 128;

pub const DEFAULT_REQUEST_TIMEOUT_MS: u64 = 60_000;
pub const DEFAULT_WEBSOCKET_HEARTBEAT_INTERVAL_MS: u64 = 30_000;
pub const DEFAULT_HOST_REGISTRATION_TIMEOUT_MS: u64 = 10_000;
pub const DEFAULT_SECRET_BINDING_TTL_MS: u64 = 24 * 60 * 60 * 1000;

pub(crate) const RELAY_MAX_PENDING_PER_CLIENT: usize = 16;
pub(crate) const RELAY_MAX_PENDING_TOTAL: usize = 256;
pub(crate) const RELAY_MAX_CHANNELS_PER_CLIENT: usize = 32;
/// Slow-consumer bound for a streaming response.
pub(crate) const RELAY_STREAM_MAX_BUFFERED_BYTES: usize = 1024 * 1024;

/// Host HTTP responses are base64 encoded inside a JSON frame over the relay
/// control socket. Leave room for JSON/header overhead around the encoded body.
pub(crate) fn relay_web_socket_payload_limit(max_body_bytes: usize) -> usize {
    max_body_bytes
        .saturating_mul(4)
        .div_ceil(3)
        .saturating_add(1024 * 1024)
}

pub(crate) fn relay_binary_message_limit(control_frame_limit: usize) -> usize {
    control_frame_limit
        .saturating_sub(BINARY_FRAME_HEADER_BYTES + BINARY_FRAME_MAX_CHANNEL_ID_BYTES)
}

#[derive(Clone, Copy, Debug)]
pub(crate) struct Limits {
    pub(crate) max_body_bytes: usize,
    pub(crate) control_frame_limit: usize,
    pub(crate) binary_message_limit: usize,
    pub(crate) outbound_buffer_limit: usize,
    pub(crate) forced_control_reserve_bytes: usize,
}

impl Limits {
    pub(crate) fn new(
        max_body_bytes: usize,
        max_websocket_payload_bytes: Option<usize>,
        max_websocket_outbound_buffer_bytes: Option<usize>,
    ) -> Self {
        let derived = relay_web_socket_payload_limit(max_body_bytes);
        let inbound_limit = max_websocket_payload_bytes.unwrap_or(derived);
        let outbound_buffer_limit = max_websocket_outbound_buffer_bytes
            .unwrap_or(relay_web_socket_payload_limit(max_body_bytes));
        let control_frame_limit = inbound_limit.min(outbound_buffer_limit);
        Self {
            max_body_bytes,
            control_frame_limit,
            binary_message_limit: relay_binary_message_limit(control_frame_limit),
            outbound_buffer_limit,
            forced_control_reserve_bytes: 64 * 1024,
        }
    }
}

#[derive(Clone, Debug)]
pub(crate) struct Timeouts {
    pub(crate) request: Duration,
    pub(crate) heartbeat: Duration,
    pub(crate) host_registration: Duration,
    pub(crate) secret_binding_ttl: Duration,
}

impl Default for Timeouts {
    fn default() -> Self {
        Self {
            request: Duration::from_millis(DEFAULT_REQUEST_TIMEOUT_MS),
            heartbeat: Duration::from_millis(DEFAULT_WEBSOCKET_HEARTBEAT_INTERVAL_MS),
            host_registration: Duration::from_millis(DEFAULT_HOST_REGISTRATION_TIMEOUT_MS),
            secret_binding_ttl: Duration::from_millis(DEFAULT_SECRET_BINDING_TTL_MS),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn payload_limit_matches_the_node_formula() {
        assert_eq!(relay_web_socket_payload_limit(0), 1024 * 1024);
        assert_eq!(relay_web_socket_payload_limit(3), 1024 * 1024 + 4);
        assert_eq!(
            relay_web_socket_payload_limit(DEFAULT_MAX_BODY_BYTES),
            90_527_062
        );
    }

    #[test]
    fn control_limit_is_the_tighter_receive_budget() {
        let limits = Limits::new(1024, Some(4096), Some(8192));
        assert_eq!(limits.control_frame_limit, 4096);
        assert_eq!(limits.binary_message_limit, 4096 - 131);
        let limits = Limits::new(1024, None, Some(3000));
        assert_eq!(limits.control_frame_limit, 3000);
        assert_eq!(limits.outbound_buffer_limit, 3000);
    }

    #[test]
    fn binary_limit_never_underflows() {
        assert_eq!(relay_binary_message_limit(0), 0);
        assert_eq!(relay_binary_message_limit(10), 0);
        assert_eq!(relay_binary_message_limit(200), 69);
    }
}
