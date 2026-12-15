#![allow(clippy::expect_used, clippy::unwrap_used, clippy::panic)]

use poracode_terminal::{
    ByteOffset, TextCursor, Utf8StreamDecoder, Utf16Offset, utf16_code_units, utf16_len,
};
use proptest::prelude::*;

/// Partition `bytes` according to `cuts` (interpreted modulo remaining length).
fn split_by_cuts(bytes: &[u8], cuts: &[usize]) -> Vec<Vec<u8>> {
    if bytes.is_empty() {
        return vec![Vec::new()];
    }
    let mut chunks = Vec::new();
    let mut offset = 0usize;
    for &cut in cuts {
        if offset >= bytes.len() {
            break;
        }
        let remaining = bytes.len() - offset;
        let len = cut % (remaining + 1);
        chunks.push(bytes[offset..offset + len].to_vec());
        offset += len;
    }
    if offset < bytes.len() {
        chunks.push(bytes[offset..].to_vec());
    }
    chunks
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(512))]

    /// Arbitrary raw byte streams split at arbitrary chunk boundaries must never
    /// panic, must account for every pushed byte and emitted UTF-16 unit, and
    /// must match single-chunk decoding for valid UTF-8.
    #[test]
    fn valid_utf8_is_chunk_boundary_invariant(
        text in ".*|\\PC*",
        cuts in prop::collection::vec(0usize..64, 0..16),
    ) {
        let raw = text.as_bytes();
        let chunks = split_by_cuts(raw, &cuts);

        let mut decoder = Utf8StreamDecoder::new();
        let mut emitted = Vec::new();
        let mut total_bytes = 0usize;

        for chunk in &chunks {
            total_bytes += chunk.len();
            let step_units = decoder.push(chunk);
            emitted.extend_from_slice(&step_units);
            prop_assert_eq!(decoder.cursor().bytes, ByteOffset(total_bytes));
            prop_assert_eq!(decoder.cursor().utf16, Utf16Offset(emitted.len()));
        }

        let tail = decoder.finish();
        emitted.extend_from_slice(&tail);

        prop_assert!(decoder.pending_bytes().is_empty());
        prop_assert_eq!(decoder.cursor().bytes, ByteOffset(raw.len()));
        prop_assert_eq!(decoder.cursor().utf16, Utf16Offset(emitted.len()));
        prop_assert_eq!(emitted.len(), utf16_len(&text));
        prop_assert_eq!(emitted, utf16_code_units(&text));
    }

    /// Arbitrary malformed/random byte streams split across random chunks must
    /// never panic, must maintain monotonic byte/UTF-16 cursor accounting, and
    /// must produce identical output to single-shot decode + finish.
    #[test]
    fn arbitrary_bytes_never_panic_and_match_single_shot(
        raw in prop::collection::vec(any::<u8>(), 0..256),
        cuts in prop::collection::vec(0usize..64, 0..24),
    ) {
        let mut single = Utf8StreamDecoder::new();
        let mut single_units = single.push(&raw);
        single_units.extend_from_slice(&single.finish());

        let mut chunked = Utf8StreamDecoder::new();
        let mut chunked_units = Vec::new();
        let mut seen_bytes = 0usize;
        for chunk in split_by_cuts(&raw, &cuts) {
            seen_bytes += chunk.len();
            let step = chunked.push(&chunk);
            chunked_units.extend_from_slice(&step);
            prop_assert_eq!(chunked.cursor().bytes, ByteOffset(seen_bytes));
            prop_assert_eq!(chunked.cursor().utf16, Utf16Offset(chunked_units.len()));
            // Pending incomplete UTF-8 prefix is at most 3 bytes.
            prop_assert!(chunked.pending_bytes().len() <= 3);
        }
        let flushed = chunked.finish();
        chunked_units.extend_from_slice(&flushed);

        prop_assert!(chunked.pending_bytes().is_empty());
        prop_assert_eq!(chunked.cursor().bytes, ByteOffset(raw.len()));
        prop_assert_eq!(chunked.cursor().utf16, Utf16Offset(chunked_units.len()));
        prop_assert_eq!(chunked_units, single_units);
    }

    /// Checked cursor advancement returns None on usize overflow and exact sums otherwise.
    #[test]
    fn text_cursor_checked_advance_handles_boundaries(
        start_bytes in prop_oneof![0usize..10_000, (usize::MAX - 16)..=usize::MAX],
        start_utf16 in prop_oneof![0usize..10_000, (usize::MAX - 16)..=usize::MAX],
        byte_delta in 0usize..32,
        unit_count in 0usize..32,
    ) {
        let cursor = TextCursor {
            bytes: ByteOffset(start_bytes),
            utf16: Utf16Offset(start_utf16),
        };
        let units = vec![0x0041u16; unit_count];
        let expected = start_bytes
            .checked_add(byte_delta)
            .zip(start_utf16.checked_add(unit_count))
            .map(|(b, u)| TextCursor {
                bytes: ByteOffset(b),
                utf16: Utf16Offset(u),
            });
        prop_assert_eq!(cursor.checked_advance(byte_delta, &units), expected);
    }
}
