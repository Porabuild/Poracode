//! Byte-level helpers: base64 (relay frame bodies and the WS upgrade key) and
//! SHA-1 (RFC 6455 `Sec-WebSocket-Accept`). Pure Rust, no dependencies.

const BASE64_ALPHABET: &[u8; 64] =
    b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/// Standard padded base64 encoding.
pub(crate) fn encode(data: &[u8]) -> String {
    let mut out = String::with_capacity(data.len().div_ceil(3) * 4);
    for chunk in data.chunks(3) {
        let b0 = u32::from(chunk[0]);
        let b1 = u32::from(*chunk.get(1).unwrap_or(&0));
        let b2 = u32::from(*chunk.get(2).unwrap_or(&0));
        let combined = (b0 << 16) | (b1 << 8) | b2;
        for slot in 0..4 {
            let shift = 18 - slot * 6;
            let index = usize::try_from((combined >> shift) & 0x3f).unwrap_or(0);
            let padding = (slot == 2 && chunk.len() < 2) || (slot == 3 && chunk.len() < 3);
            if padding {
                out.push('=');
            } else {
                out.push(BASE64_ALPHABET[index] as char);
            }
        }
    }
    out
}

/// Strict standard base64 decoding: rejects whitespace, padding errors, and a
/// non-zero trailing bit pattern. `None` for anything malformed.
pub(crate) fn decode(text: &str) -> Option<Vec<u8>> {
    let bytes = text.as_bytes();
    if !bytes.len().is_multiple_of(4) {
        return None;
    }
    let mut out = Vec::with_capacity(bytes.len() / 4 * 3);
    for (group_index, group) in bytes.chunks(4).enumerate() {
        let last_group = group_index == bytes.len() / 4 - 1;
        let mut values = [0u32; 4];
        let mut padding = 0usize;
        for (index, byte) in group.iter().enumerate() {
            if *byte == b'=' {
                if index < 2 || !last_group {
                    return None;
                }
                padding += 1;
                values[index] = 0;
                continue;
            }
            if padding > 0 {
                return None;
            }
            values[index] = u32::from(value_of(*byte)?);
        }
        if padding > 2 {
            return None;
        }
        let combined = (values[0] << 18) | (values[1] << 12) | (values[2] << 6) | values[3];
        // Padding must carry zero bits, otherwise the encoding is ambiguous.
        if padding == 2 && (combined & 0xffff) != 0 {
            return None;
        }
        if padding == 1 && (combined & 0xff) != 0 {
            return None;
        }
        let emitted = 3 - padding;
        for slot in 0..emitted {
            let shift = 16 - slot * 8;
            out.push(u8::try_from((combined >> shift) & 0xff).ok()?);
        }
    }
    Some(out)
}

fn value_of(byte: u8) -> Option<u8> {
    match byte {
        b'A'..=b'Z' => Some(byte - b'A'),
        b'a'..=b'z' => Some(byte - b'a' + 26),
        b'0'..=b'9' => Some(byte - b'0' + 52),
        b'+' => Some(62),
        b'/' => Some(63),
        _ => None,
    }
}

/// Pure-Rust SHA-1 (FIPS 180-1), sufficient for the RFC 6455 accept value.
pub(crate) fn sha1(input: &[u8]) -> [u8; 20] {
    let mut h: [u32; 5] = [
        0x6745_2301,
        0xEFCD_AB89,
        0x98BA_DCFE,
        0x1032_5476,
        0xC3D2_E1F0,
    ];
    let bit_len = (input.len() as u64).wrapping_mul(8);
    let mut msg = input.to_vec();
    msg.push(0x80);
    while msg.len() % 64 != 56 {
        msg.push(0);
    }
    msg.extend_from_slice(&bit_len.to_be_bytes());
    for chunk in msg.as_chunks::<64>().0 {
        let mut w = [0u32; 80];
        for (index, word) in w.iter_mut().take(16).enumerate() {
            let offset = index * 4;
            *word = u32::from_be_bytes([
                chunk[offset],
                chunk[offset + 1],
                chunk[offset + 2],
                chunk[offset + 3],
            ]);
        }
        for index in 16..80 {
            w[index] = (w[index - 3] ^ w[index - 8] ^ w[index - 14] ^ w[index - 16]).rotate_left(1);
        }
        let (mut a, mut b, mut c, mut d, mut e) = (h[0], h[1], h[2], h[3], h[4]);
        for (index, word) in w.iter().enumerate() {
            let (f, k) = if index < 20 {
                ((b & c) | ((!b) & d), 0x5A82_7999)
            } else if index < 40 {
                (b ^ c ^ d, 0x6ED9_EBA1)
            } else if index < 60 {
                ((b & c) | (b & d) | (c & d), 0x8F1B_BCDC)
            } else {
                (b ^ c ^ d, 0xCA62_C1D6)
            };
            let tmp = a
                .rotate_left(5)
                .wrapping_add(f)
                .wrapping_add(e)
                .wrapping_add(k)
                .wrapping_add(*word);
            e = d;
            d = c;
            c = b.rotate_left(30);
            b = a;
            a = tmp;
        }
        h[0] = h[0].wrapping_add(a);
        h[1] = h[1].wrapping_add(b);
        h[2] = h[2].wrapping_add(c);
        h[3] = h[3].wrapping_add(d);
        h[4] = h[4].wrapping_add(e);
    }
    let mut out = [0u8; 20];
    for (index, word) in h.iter().enumerate() {
        out[index * 4..index * 4 + 4].copy_from_slice(&word.to_be_bytes());
    }
    out
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;

    #[test]
    fn base64_round_trips_every_length() {
        for length in 0..64 {
            let data: Vec<u8> = (0..length).map(|value| (value * 37 % 251) as u8).collect();
            let encoded = encode(&data);
            assert_eq!(decode(&encoded).unwrap(), data);
        }
    }

    #[test]
    fn base64_known_vectors() {
        assert_eq!(encode(b""), "");
        assert_eq!(encode(b"f"), "Zg==");
        assert_eq!(encode(b"fo"), "Zm8=");
        assert_eq!(encode(b"foo"), "Zm9v");
        assert_eq!(encode(b"hello world"), "aGVsbG8gd29ybGQ=");
        assert_eq!(decode("aGVsbG8gd29ybGQ=").unwrap(), b"hello world");
    }

    #[test]
    fn base64_rejects_malformed_input() {
        for input in ["a", "ab", "abc", "====", "Zg===", "Zg =", "Zg==Zg=="] {
            assert!(decode(input).is_none(), "accepted {input:?}");
        }
        // Non-zero padding bits are not a canonical encoding.
        assert!(decode("Zh==").is_none());
    }

    #[test]
    fn sha1_known_vectors() {
        assert_eq!(
            sha1(b"abc"),
            [
                0xa9, 0x99, 0x3e, 0x36, 0x47, 0x06, 0x81, 0x6a, 0xba, 0x3e, 0x25, 0x71, 0x78, 0x50,
                0xc2, 0x6c, 0x9c, 0xd0, 0xd8, 0x9d,
            ]
        );
        assert_eq!(
            sha1(b""),
            [
                0xda, 0x39, 0xa3, 0xee, 0x5e, 0x6b, 0x4b, 0x0d, 0x32, 0x55, 0xbf, 0xef, 0x95, 0x60,
                0x18, 0x90, 0xaf, 0xd8, 0x07, 0x09,
            ]
        );
    }
}
