//! Forward-origin policy parity with
//! `src/host/remote/portForward/forwardOrigin.ts`.
//!
//! A configured `PORACODE_RELAY_FORWARD_BASE_URL` reserves a DNS namespace
//! (`f-<ownerId>-<forwardId-hex>.<base>`) per registered host. The owner id is
//! an HMAC of the host id keyed by a dedicated 32-byte origin secret, so the
//! relay never derives routing identity from the relay password. Pure Rust:
//! SHA-256/HMAC are implemented here because the crate depends only on
//! `serde_json`.

const OWNER_HEX_LENGTH: usize = 24;
const FORWARD_HEX_LENGTH: usize = 32;
const ORIGIN_SECRET_LENGTH: usize = 43;
const HMAC_BLOCK_BYTES: usize = 64;

/// Relay-derived routing context for one visitor request or channel.
#[derive(Clone, Debug)]
pub(crate) struct ForwardContext {
    pub(crate) forward_id: String,
    pub(crate) origin: String,
}

#[derive(Clone, Debug)]
pub(crate) struct ForwardIdentity {
    pub(crate) owner_id: String,
    pub(crate) forward_id: String,
}

/// Mirrors `ForwardOriginPolicy`: a canonical HTTPS DNS origin without a path
/// or credentials. DNS, certificate, and cookie-site deployment validation
/// remain separate concerns.
#[derive(Clone, Debug)]
pub(crate) struct ForwardOriginPolicy {
    base_url: String,
    hostname: String,
    port: String,
}

impl ForwardOriginPolicy {
    pub(crate) fn parse(value: &str) -> Option<Self> {
        let trimmed = value.trim();
        let (scheme, rest) = trimmed.split_once("://")?;
        if !scheme.eq_ignore_ascii_case("https") {
            return None;
        }
        if rest.contains('?') || rest.contains('#') || rest.contains('@') {
            return None;
        }
        let authority = rest.strip_suffix('/').unwrap_or(rest);
        if authority.is_empty() || authority.contains('/') {
            return None;
        }
        let (hostname, port) = split_authority(authority)?;
        if hostname.len() > 193 || hostname.parse::<std::net::IpAddr>().is_ok() {
            return None;
        }
        for label in hostname.split('.') {
            if label.is_empty()
                || label.len() > 63
                || !label
                    .bytes()
                    .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-')
                || !label
                    .as_bytes()
                    .first()
                    .is_some_and(u8::is_ascii_alphanumeric)
                || !label
                    .as_bytes()
                    .last()
                    .is_some_and(u8::is_ascii_alphanumeric)
            {
                return None;
            }
        }
        let port = normalize_port(&port)?;
        let base_url = format!("https://{hostname}{}", port_suffix(&port));
        Some(Self {
            base_url,
            hostname,
            port,
        })
    }

    pub(crate) fn base_url(&self) -> &str {
        &self.base_url
    }

    /// `https://f-<ownerId>-<forwardId without dashes>.<base hostname>[:port]`.
    pub(crate) fn origin_for(&self, owner_id: &str, forward_id: &str) -> Option<String> {
        if !is_lower_hex(owner_id, OWNER_HEX_LENGTH) || !is_forward_id(forward_id) {
            return None;
        }
        let hex: String = forward_id
            .chars()
            .filter(|character| *character != '-')
            .collect();
        Some(format!(
            "https://f-{owner_id}-{hex}.{}{}",
            self.hostname,
            port_suffix(&self.port)
        ))
    }

    /// Includes malformed child labels and wrong ports so callers cannot fall
    /// through to API/control handlers when exact resolution fails.
    pub(crate) fn contains_hostname(&self, authority: &str) -> bool {
        let Some((hostname, _port)) = parse_host(authority) else {
            return false;
        };
        let hostname = hostname.strip_suffix('.').unwrap_or(&hostname);
        hostname == self.hostname || hostname.ends_with(&format!(".{}", self.hostname))
    }

    pub(crate) fn resolve_authority(&self, authority: &str) -> Option<ForwardIdentity> {
        let (hostname, port) = split_authority(authority)?;
        if normalize_port(&port)? != self.port {
            return None;
        }
        let label = hostname.strip_suffix(&format!(".{}", self.hostname))?;
        let (owner_id, hex) = parse_forward_label(label)?;
        Some(ForwardIdentity {
            owner_id: owner_id.to_owned(),
            forward_id: format!(
                "{}-{}-{}-{}-{}",
                &hex[0..8],
                &hex[8..12],
                &hex[12..16],
                &hex[16..20],
                &hex[20..32]
            ),
        })
    }
}

/// Previously minted origins remain reserved after ingress configuration
/// changes or disappears; they must never start serving the host's own API.
pub(crate) fn is_forward_origin_authority(authority: &str) -> bool {
    let Some((hostname, _port)) = parse_host(authority) else {
        return false;
    };
    hostname
        .split('.')
        .next()
        .and_then(parse_forward_label)
        .is_some()
}

/// Bind the namespace to a dedicated random 32-byte origin secret, never the
/// relay password.
pub(crate) fn derive_forward_owner(origin_secret: &str, server_id: &str) -> Option<String> {
    let key = decode_origin_secret(origin_secret)?;
    if server_id.is_empty() {
        return None;
    }
    let digest = hmac_sha256(
        &key,
        &[b"poracode-forward-origin-v1\0", server_id.as_bytes()],
    );
    Some(hex_lower(&digest[..12]))
}

/// Canonical 32-byte base64url secret (the schema's
/// `^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$`).
pub(crate) fn is_origin_secret(text: &str) -> bool {
    decode_origin_secret(text).is_some()
}

fn parse_forward_label(label: &str) -> Option<(&str, &str)> {
    let rest = label.strip_prefix("f-")?;
    let (owner_id, hex) = rest.split_once('-')?;
    if !is_lower_hex(owner_id, OWNER_HEX_LENGTH) || !is_lower_hex(hex, FORWARD_HEX_LENGTH) {
        return None;
    }
    Some((owner_id, hex))
}

fn is_forward_id(value: &str) -> bool {
    let bytes = value.as_bytes();
    bytes.len() == 36
        && bytes.iter().enumerate().all(|(index, byte)| {
            if matches!(index, 8 | 13 | 18 | 23) {
                *byte == b'-'
            } else {
                byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase()
            }
        })
}

fn is_lower_hex(value: &str, length: usize) -> bool {
    value.len() == length
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

fn parse_host(authority: &str) -> Option<(String, String)> {
    if authority.is_empty()
        || !authority
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'-' | b':'))
    {
        return None;
    }
    split_authority(authority)
}

fn split_authority(authority: &str) -> Option<(String, String)> {
    let (hostname, port) = match authority.rsplit_once(':') {
        Some((hostname, port)) => {
            if hostname.contains(':') {
                return None;
            }
            (hostname, port)
        }
        None => (authority, ""),
    };
    if hostname.is_empty() {
        return None;
    }
    Some((hostname.to_ascii_lowercase(), port.to_owned()))
}

/// `new URL()` drops the default HTTPS port; the policy stores it that way.
fn normalize_port(port: &str) -> Option<String> {
    if port.is_empty() {
        return Some(String::new());
    }
    if !port.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    let value: u32 = port.parse().ok()?;
    if value > 65535 {
        return None;
    }
    if value == 443 {
        Some(String::new())
    } else {
        Some(value.to_string())
    }
}

fn port_suffix(port: &str) -> String {
    if port.is_empty() {
        String::new()
    } else {
        format!(":{port}")
    }
}

fn decode_origin_secret(text: &str) -> Option<[u8; 32]> {
    let bytes = text.as_bytes();
    if bytes.len() != ORIGIN_SECRET_LENGTH {
        return None;
    }
    for (index, byte) in bytes.iter().enumerate() {
        if index == ORIGIN_SECRET_LENGTH - 1 {
            // Base64url canonical encoding of 32 bytes: only indices that are
            // multiples of four can end the string (low two bits zero).
            if !b"AEIMQUYcgkosw048".contains(byte) {
                return None;
            }
        } else if !(byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_')) {
            return None;
        }
    }
    let mut out = [0u8; 32];
    let mut buffer = 0u32;
    let mut bits = 0u32;
    let mut index = 0usize;
    for byte in bytes {
        let value = base64url_value(*byte)?;
        buffer = (buffer << 6) | u32::from(value);
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out[index] = u8::try_from((buffer >> bits) & 0xff).ok()?;
            index += 1;
        }
    }
    (index == out.len()).then_some(out)
}

fn base64url_value(byte: u8) -> Option<u8> {
    match byte {
        b'A'..=b'Z' => Some(byte - b'A'),
        b'a'..=b'z' => Some(byte - b'a' + 26),
        b'0'..=b'9' => Some(byte - b'0' + 52),
        b'-' => Some(62),
        b'_' => Some(63),
        _ => None,
    }
}

fn hex_lower(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        out.push(char::from(HEX[usize::from(byte >> 4)]));
        out.push(char::from(HEX[usize::from(byte & 0x0f)]));
    }
    out
}

fn hmac_sha256(key: &[u8], parts: &[&[u8]]) -> [u8; 32] {
    let mut normalized = [0u8; HMAC_BLOCK_BYTES];
    if key.len() > HMAC_BLOCK_BYTES {
        normalized[..32].copy_from_slice(&sha256(key));
    } else {
        normalized[..key.len()].copy_from_slice(key);
    }
    let mut inner = [0x36u8; HMAC_BLOCK_BYTES];
    let mut outer = [0x5cu8; HMAC_BLOCK_BYTES];
    for index in 0..HMAC_BLOCK_BYTES {
        inner[index] ^= normalized[index];
        outer[index] ^= normalized[index];
    }
    let mut inner_data = Vec::with_capacity(HMAC_BLOCK_BYTES + 64);
    inner_data.extend_from_slice(&inner);
    for part in parts {
        inner_data.extend_from_slice(part);
    }
    let mut outer_data = Vec::with_capacity(HMAC_BLOCK_BYTES + 32);
    outer_data.extend_from_slice(&outer);
    outer_data.extend_from_slice(&sha256(&inner_data));
    sha256(&outer_data)
}

fn sha256(input: &[u8]) -> [u8; 32] {
    const INITIAL: [u32; 8] = [
        0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab,
        0x5be0cd19,
    ];
    const ROUND: [u32; 64] = [
        0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4,
        0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe,
        0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f,
        0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7,
        0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc,
        0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
        0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116,
        0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
        0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7,
        0xc67178f2,
    ];
    let bit_length = (input.len() as u64).wrapping_mul(8);
    let mut message = input.to_vec();
    message.push(0x80);
    while message.len() % 64 != 56 {
        message.push(0);
    }
    message.extend_from_slice(&bit_length.to_be_bytes());
    let mut state = INITIAL;
    for block in message.as_chunks::<64>().0 {
        let mut words = [0u32; 64];
        for (index, chunk) in block.as_chunks::<4>().0.iter().enumerate() {
            words[index] = u32::from_be_bytes(*chunk);
        }
        for index in 16..64 {
            let s0 = words[index - 15].rotate_right(7)
                ^ words[index - 15].rotate_right(18)
                ^ (words[index - 15] >> 3);
            let s1 = words[index - 2].rotate_right(17)
                ^ words[index - 2].rotate_right(19)
                ^ (words[index - 2] >> 10);
            words[index] = words[index - 16]
                .wrapping_add(s0)
                .wrapping_add(words[index - 7])
                .wrapping_add(s1);
        }
        let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut h] = state;
        for index in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let choice = (e & f) ^ (!e & g);
            let temp1 = h
                .wrapping_add(s1)
                .wrapping_add(choice)
                .wrapping_add(ROUND[index])
                .wrapping_add(words[index]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let majority = (a & b) ^ (a & c) ^ (b & c);
            let temp2 = s0.wrapping_add(majority);
            h = g;
            g = f;
            f = e;
            e = d.wrapping_add(temp1);
            d = c;
            c = b;
            b = a;
            a = temp1.wrapping_add(temp2);
        }
        for (slot, value) in state.iter_mut().zip([a, b, c, d, e, f, g, h]) {
            *slot = slot.wrapping_add(value);
        }
    }
    let mut digest = [0u8; 32];
    for (index, word) in state.iter().enumerate() {
        digest[index * 4..index * 4 + 4].copy_from_slice(&word.to_be_bytes());
    }
    digest
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;

    #[test]
    fn sha256_matches_known_vectors() {
        assert_eq!(
            hex_lower(&sha256(b"abc")),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        assert_eq!(
            hex_lower(&sha256(b"")),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
    }

    #[test]
    fn hmac_sha256_matches_rfc4231_case_one() {
        let key = [0x0bu8; 20];
        assert_eq!(
            hex_lower(&hmac_sha256(&key, &[b"Hi There"])),
            "b0344c61d8db38535ca8afceaf0bf12b881dc200c9833da726e9376c2e32cff7"
        );
    }

    #[test]
    fn derives_the_same_owner_as_the_node_policy() {
        // Node: createHmac("sha256", Buffer.alloc(32, 1))
        //   .update("poracode-forward-origin-v1\0").update("srv-1")
        //   .digest("hex").slice(0, 24)
        let secret = "AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE";
        assert!(is_origin_secret(secret));
        assert_eq!(
            derive_forward_owner(secret, "srv-1").unwrap(),
            "4f1b56c1b0009ce9f47ea9ab"
        );
    }

    #[test]
    fn origin_secret_schema_is_canonical() {
        assert!(is_origin_secret(
            "AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE"
        ));
        assert!(!is_origin_secret(
            "AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQB"
        ));
        assert!(!is_origin_secret("not a secret"));
        assert!(!is_origin_secret(""));
        assert!(!is_origin_secret(&"A".repeat(42)));
    }

    #[test]
    fn policy_builds_and_resolves_child_hostnames() {
        let policy = ForwardOriginPolicy::parse("https://apps.example.test").unwrap();
        assert_eq!(policy.base_url(), "https://apps.example.test");
        let owner = "0123456789abcdef01234567";
        let forward = "01234567-89ab-4cde-8f01-23456789abcd";
        let origin = policy.origin_for(owner, forward).unwrap();
        assert_eq!(
            origin,
            "https://f-0123456789abcdef01234567-0123456789ab4cde8f0123456789abcd.apps.example.test"
        );
        let authority = origin.strip_prefix("https://").unwrap();
        assert!(policy.contains_hostname(authority));
        let identity = policy.resolve_authority(authority).unwrap();
        assert_eq!(identity.owner_id, owner);
        assert_eq!(identity.forward_id, forward);
        assert!(is_forward_origin_authority(
            "f-0123456789abcdef01234567-0123456789ab4cde8f0123456789abcd.old.test"
        ));
        assert!(!is_forward_origin_authority("api.apps.example.test"));
    }

    #[test]
    fn policy_accepts_explicit_ports_and_rejects_bad_origins() {
        let policy = ForwardOriginPolicy::parse("https://apps.example.test:8443/").unwrap();
        assert_eq!(policy.base_url(), "https://apps.example.test:8443");
        let owner = "0123456789abcdef01234567";
        let forward = "01234567-89ab-4cde-8f01-23456789abcd";
        let origin = policy.origin_for(owner, forward).unwrap();
        assert!(origin.ends_with(".apps.example.test:8443"));
        let authority = origin.strip_prefix("https://").unwrap();
        assert!(policy.resolve_authority(authority).is_some());
        assert!(
            policy
                .resolve_authority(&authority.replace(":8443", ":9443"))
                .is_none()
        );
        for bad in [
            "http://apps.example.test",
            "https://apps.example.test/path",
            "https://user@app.example.test",
            "https://127.0.0.1",
            "https://apps example.test",
            "https://apps.example.test?x=1",
        ] {
            assert!(ForwardOriginPolicy::parse(bad).is_none(), "{bad}");
        }
    }
}
