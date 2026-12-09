//! The canonical shadow projection (format version 1).
//!
//! This module is the byte-level contract between the Rust shadow and the
//! TypeScript oracle. See `README.md` for the prose specification; the
//! implementation here and the integration tests pin every byte.

/// Bumped whenever any byte of the canonical projection can change.
pub const SHADOW_PROJECTION_VERSION: u32 = 1;

/// First line of every projection, including the format version.
pub const PROJECTION_MAGIC: &str = "hostdb-shadow/v1";

/// The full slice-1 projection: the ledger row set plus the production
/// `readStreamHighWater` view.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Projection {
    /// `app_state.schema_version`, already cross-checked against the manifest.
    pub schema_version: i64,
    pub ledger: LedgerProjection,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LedgerProjection {
    /// The snapshot predates schema 83 and has no ledger table at all.
    Absent,
    /// Schema 83+ with the exact v83 ledger shape.
    Present {
        /// Every ledger row, sorted by the composite primary key.
        rows: Vec<LedgerRow>,
        /// One entry per execution generation in `rows`: the row with the
        /// greatest SQLite `rowid` for that execution, sorted by execution id.
        latest: Vec<LatestRow>,
    },
}

/// One full ledger row. Text is kept as the exact stored bytes; it is not
/// required to be valid UTF-8 (the canonical encoder is lossless either way).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LedgerRow {
    pub execution_generation_id: Vec<u8>,
    pub stream_generation_id: Vec<u8>,
    pub scope_key: Vec<u8>,
    pub root_id: Vec<u8>,
    pub committed_high_water_byte: i64,
    pub commit_seq: i64,
    pub committed_at: Vec<u8>,
}

/// The production `readStreamHighWater(executionGenerationId)` result.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LatestRow {
    pub execution_generation_id: Vec<u8>,
    pub stream_generation_id: Vec<u8>,
    pub committed_high_water_byte: i64,
}

impl Projection {
    /// Render the canonical bytes exactly as specified by format version 1.
    ///
    /// The result is UTF-8, uses LF only, always ends with LF, and contains no
    /// host-clock or environment-derived data.
    pub fn canonical_bytes(&self) -> Vec<u8> {
        let mut output = String::new();
        output.push_str(PROJECTION_MAGIC);
        output.push('\n');
        output.push_str("shadowProjectionVersion\t");
        output.push_str(&SHADOW_PROJECTION_VERSION.to_string());
        output.push('\n');
        output.push_str("schemaVersion\t");
        output.push_str(&self.schema_version.to_string());
        output.push('\n');
        match &self.ledger {
            LedgerProjection::Absent => {
                output.push_str("ledger\tABSENT\n");
                output.push_str("rows\t0\n");
                output.push_str("latest\t0\n");
            }
            LedgerProjection::Present { rows, latest } => {
                output.push_str("ledger\tPRESENT\n");
                output.push_str("rows\t");
                output.push_str(&rows.len().to_string());
                output.push('\n');
                output.push_str("latest\t");
                output.push_str(&latest.len().to_string());
                output.push('\n');
                for row in rows {
                    output.push_str("row");
                    push_field(
                        &mut output,
                        "execution_generation_id",
                        &encode_text_field(&row.execution_generation_id),
                    );
                    push_field(
                        &mut output,
                        "stream_generation_id",
                        &encode_text_field(&row.stream_generation_id),
                    );
                    push_field(&mut output, "scope_key", &encode_text_field(&row.scope_key));
                    push_field(&mut output, "root_id", &encode_text_field(&row.root_id));
                    push_field(
                        &mut output,
                        "committed_high_water_byte",
                        &encode_integer(row.committed_high_water_byte),
                    );
                    push_field(&mut output, "commit_seq", &encode_integer(row.commit_seq));
                    push_field(
                        &mut output,
                        "committed_at",
                        &encode_text_field(&row.committed_at),
                    );
                    output.push('\n');
                }
                for row in latest {
                    output.push_str("latest");
                    push_field(
                        &mut output,
                        "execution_generation_id",
                        &encode_text_field(&row.execution_generation_id),
                    );
                    push_field(
                        &mut output,
                        "stream_generation_id",
                        &encode_text_field(&row.stream_generation_id),
                    );
                    push_field(
                        &mut output,
                        "committed_high_water_byte",
                        &encode_integer(row.committed_high_water_byte),
                    );
                    output.push('\n');
                }
            }
        }
        output.into_bytes()
    }
}

fn push_field(output: &mut String, name: &str, encoded_value: &str) {
    output.push('\t');
    output.push_str(name);
    output.push('=');
    output.push_str(encoded_value);
}

/// Encode SQLite TEXT bytes as `TEXT:"..."` payload.
///
/// See the README for the exact escape grammar. The short version: ASCII
/// printable characters are literal except `"` and `\`, control bytes and any
/// byte that is not part of a valid UTF-8 scalar sequence become `\xNN`
/// (uppercase hex), and valid multi-byte UTF-8 sequences are emitted as their
/// original bytes.
fn encode_text_field(bytes: &[u8]) -> String {
    format!("TEXT:{}", encode_text(bytes))
}

/// Encode the quoted, escaped text payload itself, without the `TEXT:` prefix.
/// Public so a TypeScript/other-language oracle can share the escaping tests.
pub fn encode_text(bytes: &[u8]) -> String {
    let mut output = String::with_capacity(bytes.len() + 2);
    output.push('"');
    let mut index = 0;
    while index < bytes.len() {
        let byte = bytes[index];
        if byte < 0x80 {
            match byte {
                b'"' => output.push_str("\\\""),
                b'\\' => output.push_str("\\\\"),
                0x00..=0x1f | 0x7f => push_hex_escape(&mut output, byte),
                _ => output.push(char::from(byte)),
            }
            index += 1;
            continue;
        }
        if let Some(length) = utf8_scalar_len(bytes, index) {
            // `utf8_scalar_len` applies the same validity rules as
            // `std::str::from_utf8` (lead/second/continuation ranges, length
            // bounds, no overlongs or surrogates), so this conversion cannot
            // fail for a returned length. The error arm is unreachable; it
            // asserts loudly in debug builds and, in release, escapes the same
            // bytes losslessly rather than silently dropping canonical data.
            match std::str::from_utf8(&bytes[index..index + length]) {
                Ok(scalar) => output.push_str(scalar),
                Err(_) => {
                    debug_assert!(
                        std::str::from_utf8(&bytes[index..index + length]).is_ok(),
                        "utf8_scalar_len accepted a sequence that is not valid UTF-8"
                    );
                    for byte in &bytes[index..index + length] {
                        push_hex_escape(&mut output, *byte);
                    }
                }
            }
            index += length;
        } else {
            // Lone surrogates (CESU-8), overlongs, truncated sequences, and any
            // other invalid byte are represented one byte at a time.
            push_hex_escape(&mut output, byte);
            index += 1;
        }
    }
    output.push('"');
    output
}

/// Encode a SQLite INTEGER as `INT:<decimal>` payload.
pub fn encode_integer(value: i64) -> String {
    format!("INT:{value}")
}

/// Encode a BLOB as `BLOB:<lowercase hex>` payload. Empty blobs are `BLOB:`.
pub fn encode_blob(bytes: &[u8]) -> String {
    format!("BLOB:{}", lower_hex(bytes))
}

/// Canonical representation of SQL NULL. Reserved for future projections;
/// every slice-1 column is NOT NULL, so a NULL here is a refusal.
pub const NULL_VALUE: &str = "NULL";

/// Lowercase hexadecimal, two characters per byte. Shared with the manifest
/// SHA-256 comparison so both sinks use one spelling.
pub fn lower_hex(bytes: &[u8]) -> String {
    const DIGITS: &[u8; 16] = b"0123456789abcdef";
    let mut output = String::with_capacity(bytes.len() * 2);
    for &byte in bytes {
        output.push(char::from(DIGITS[usize::from(byte >> 4)]));
        output.push(char::from(DIGITS[usize::from(byte & 0x0f)]));
    }
    output
}

fn push_hex_escape(output: &mut String, byte: u8) {
    const DIGITS: &[u8; 16] = b"0123456789ABCDEF";
    output.push_str("\\x");
    output.push(char::from(DIGITS[usize::from(byte >> 4)]));
    output.push(char::from(DIGITS[usize::from(byte & 0x0f)]));
}

/// Length of a strictly valid UTF-8 scalar sequence at `index`, or `None`.
///
/// Unlike `std::str::from_utf8`, this is called per byte so the encoder can
/// continue after invalid input. It rejects surrogate code points, overlong
/// encodings, and values above U+10FFFF.
fn utf8_scalar_len(bytes: &[u8], index: usize) -> Option<usize> {
    let first = *bytes.get(index)?;
    let (length, second_min, second_max) = match first {
        0xc2..=0xdf => (2, 0x80, 0xbf),
        0xe0 => (3, 0xa0, 0xbf),
        0xe1..=0xec => (3, 0x80, 0xbf),
        0xed => (3, 0x80, 0x9f),
        0xee..=0xef => (3, 0x80, 0xbf),
        0xf0 => (4, 0x90, 0xbf),
        0xf1..=0xf3 => (4, 0x80, 0xbf),
        0xf4 => (4, 0x80, 0x8f),
        _ => return None,
    };
    if index + length > bytes.len() {
        return None;
    }
    let second = bytes[index + 1];
    if !(second_min..=second_max).contains(&second) {
        return None;
    }
    for byte in &bytes[index + 2..index + length] {
        if !(0x80..=0xbf).contains(byte) {
            return None;
        }
    }
    Some(length)
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

    use super::*;

    #[test]
    fn text_escapes_are_lossless_and_pinned() {
        assert_eq!(encode_text(b"plain"), "\"plain\"");
        assert_eq!(encode_text(b"quote\"slash\\"), "\"quote\\\"slash\\\\\"");
        assert_eq!(
            encode_text(b"tab\tline\nnul\0del\x7f"),
            "\"tab\\x09line\\x0Anul\\x00del\\x7F\""
        );
        assert_eq!(encode_text("日本語".as_bytes()), "\"日本語\"");
        assert_eq!(encode_text("😀".as_bytes()), "\"😀\"");
        // UTF-8-encoded lone high surrogate (CESU-8 style) must not be decoded.
        assert_eq!(encode_text(&[0xed, 0xa0, 0x80]), "\"\\xED\\xA0\\x80\"");
        // Truncated and overlong sequences are escaped byte-by-byte.
        assert_eq!(encode_text(&[0xe3, 0x81]), "\"\\xE3\\x81\"");
        assert_eq!(encode_text(&[0xc0, 0xaf]), "\"\\xC0\\xAF\"");
        // A literal backslash-x sequence survives because backslash is escaped.
        assert_eq!(encode_text(b"\\x41"), "\"\\\\x41\"");
    }

    #[test]
    fn integer_and_blob_payloads_are_pinned() {
        assert_eq!(encode_integer(0), "INT:0");
        assert_eq!(encode_integer(-1), "INT:-1");
        assert_eq!(encode_integer(i64::MAX), "INT:9223372036854775807");
        assert_eq!(encode_blob(b""), "BLOB:");
        assert_eq!(encode_blob(&[0x00, 0xff, 0xab]), "BLOB:00ffab");
        assert_eq!(lower_hex(&[0x0a, 0xf1]), "0af1");
    }
}
