//! Opaque request/channel ids and the relay's stable per-peer visitor id.
//!
//! Request ids are UUID-v4 shaped so hosts can treat them like the ids the
//! Node relay minted with `crypto.randomUUID`. Entropy comes from
//! `RandomState` (OS-seeded SipHash keys) plus time and a counter; these ids
//! are opaque routing keys, not security tokens.

use std::collections::hash_map::RandomState;
use std::hash::{BuildHasher, Hasher};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

static COUNTER: AtomicU64 = AtomicU64::new(0);

fn fill_random(out: &mut [u8]) {
    let mut offset = 0;
    while offset < out.len() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|duration| duration.as_nanos())
            .unwrap_or(0);
        let counter = COUNTER.fetch_add(1, Ordering::Relaxed);
        for round in 0..4u64 {
            let state = RandomState::new();
            let mut hasher = state.build_hasher();
            hasher.write_u128(nanos);
            hasher.write_u64(counter);
            hasher.write_u64(round);
            let word = hasher.finish().to_le_bytes();
            let take = word.len().min(out.len() - offset);
            out[offset..offset + take].copy_from_slice(&word[..take]);
            offset += take;
            if offset >= out.len() {
                break;
            }
        }
    }
}

pub(crate) fn random_bytes<const N: usize>() -> [u8; N] {
    let mut out = [0u8; N];
    fill_random(&mut out);
    out
}

/// A UUID-v4 shaped opaque id (`8-4-4-4-12` lowercase hex).
pub(crate) fn uuid_v4() -> String {
    let mut bytes: [u8; 16] = random_bytes();
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    let mut out = String::with_capacity(36);
    for (index, byte) in bytes.iter().enumerate() {
        if matches!(index, 4 | 6 | 8 | 10) {
            out.push('-');
        }
        out.push_str(&format!("{byte:02x}"));
    }
    out
}

/// Derive a stable, opaque identity from the socket peer (never headers).
/// Mapped IPv4 addresses normalize to the plain form so both address forms
/// agree, exactly like `relayVisitorClientId` in the Node relay.
pub(crate) fn relay_visitor_client_id(salt: &[u8; 32], remote_address: Option<&str>) -> String {
    let raw = remote_address.unwrap_or("unknown");
    let normalized = raw.strip_prefix("::ffff:").unwrap_or(raw);
    let mut input = Vec::with_capacity(salt.len() + normalized.len() + 1);
    input.extend_from_slice(salt);
    input.push(0);
    input.extend_from_slice(normalized.as_bytes());
    let first = fnv1a64(&input, 0xcbf2_9ce4_8422_2325);
    let second = fnv1a64(&input, 0x8422_2325_cbf2_9ce4);
    format!("{first:016x}{second:016x}")
}

fn fnv1a64(input: &[u8], seed: u64) -> u64 {
    let mut hash = seed;
    for byte in input {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    hash
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn uuid_is_v4_shaped_and_unique() {
        let first = uuid_v4();
        let second = uuid_v4();
        assert_eq!(first.len(), 36);
        assert_ne!(first, second);
        let parts: Vec<&str> = first.split('-').collect();
        assert_eq!(
            parts.iter().map(|part| part.len()).collect::<Vec<_>>(),
            [8, 4, 4, 4, 12]
        );
        assert_eq!(&first[14..15], "4");
        assert!(matches!(&first[19..20], "8" | "9" | "a" | "b"));
        assert!(first.chars().all(|ch| ch == '-' || ch.is_ascii_hexdigit()));
    }

    #[test]
    fn visitor_id_is_stable_and_normalizes_mapped_ipv4() {
        let salt = [7u8; 32];
        let first = relay_visitor_client_id(&salt, Some("127.0.0.1"));
        assert_eq!(first, relay_visitor_client_id(&salt, Some("127.0.0.1")));
        assert_eq!(
            first,
            relay_visitor_client_id(&salt, Some("::ffff:127.0.0.1"))
        );
        assert_ne!(first, relay_visitor_client_id(&salt, Some("127.0.0.2")));
        assert_eq!(first.len(), 32);
    }

    #[test]
    fn visitor_id_handles_a_missing_peer() {
        let salt = [1u8; 32];
        assert_eq!(
            relay_visitor_client_id(&salt, None),
            relay_visitor_client_id(&salt, Some("unknown"))
        );
    }
}
