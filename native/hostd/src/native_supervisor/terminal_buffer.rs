use std::collections::VecDeque;

use crate::scrollback::{MAX_TERMINAL_COLS, MIN_TERMINAL_COLS, TerminalColumnChange, utf16_len};

const MAX_COLUMN_CHANGES: usize = 1024;
const SCROLLBACK_BLOCK_BYTES: usize = 4096;

#[derive(Default)]
pub(super) struct Utf8StreamBuffer {
    pending: Vec<u8>,
}

impl Utf8StreamBuffer {
    pub(super) fn push(&mut self, bytes: &[u8]) -> String {
        if self.pending.is_empty()
            && let Ok(valid) = std::str::from_utf8(bytes)
        {
            return valid.to_owned();
        }
        self.pending.extend_from_slice(bytes);
        let mut out = String::new();
        let mut offset = 0;
        while offset < self.pending.len() {
            match std::str::from_utf8(&self.pending[offset..]) {
                Ok(valid) => {
                    out.push_str(valid);
                    offset = self.pending.len();
                }
                Err(err) => {
                    let valid_end = offset + err.valid_up_to();
                    if let Ok(prefix) = std::str::from_utf8(&self.pending[offset..valid_end]) {
                        out.push_str(prefix);
                    }
                    offset = valid_end;
                    match err.error_len() {
                        None => break,
                        Some(len) => {
                            out.push('\u{FFFD}');
                            offset += len;
                        }
                    }
                }
            }
        }
        self.pending.drain(..offset);
        if self.pending.capacity() > SCROLLBACK_BLOCK_BYTES {
            self.pending = self.pending.to_vec();
        }
        out
    }

    /// Bytes of an unfinished character, not yet part of any returned text.
    pub(super) fn pending_len(&self) -> u64 {
        self.pending.len() as u64
    }

    pub(super) fn finish(&mut self) -> String {
        if self.pending.is_empty() {
            return String::new();
        }
        let leftover = std::mem::take(&mut self.pending);
        String::from_utf8_lossy(&leftover).into_owned()
    }
}

/// Splits after `units` UTF-16 code units, or at the next character.
fn split_utf16(text: &str, units: usize) -> (&str, &str) {
    let mut seen = 0;
    for (byte, ch) in text.char_indices() {
        if seen >= units {
            return text.split_at(byte);
        }
        seen += ch.len_utf16();
    }
    (text, "")
}

#[derive(Clone, Debug)]
pub(super) struct LiveScrollbackRing {
    chunks: VecDeque<String>,
    chunk_utf16: VecDeque<usize>,
    head_offset: usize,
    retained_chars: usize,
    pub(super) output_length: usize,
    pub(super) from_cursor: usize,
    column_changes: VecDeque<TerminalColumnChange>,
    max_chars: usize,
}

impl LiveScrollbackRing {
    pub(super) fn new(max_chars: usize) -> Self {
        Self {
            chunks: VecDeque::new(),
            chunk_utf16: VecDeque::new(),
            head_offset: 0,
            retained_chars: 0,
            output_length: 0,
            from_cursor: 0,
            column_changes: VecDeque::new(),
            max_chars,
        }
    }

    /// Continues a saved transcript that ends at `output_length`.
    pub(super) fn restored(
        max_chars: usize,
        output_length: usize,
        text: &str,
        columns: &[TerminalColumnChange],
    ) -> Self {
        let mut ring = Self::new(max_chars);
        ring.output_length = output_length.saturating_sub(utf16_len(text));
        ring.from_cursor = ring.output_length;
        let mut rest = text;
        let mut width = None;
        for change in columns {
            let (before, after) =
                split_utf16(rest, change.from_cursor.saturating_sub(ring.output_length));
            ring.append(before, width);
            rest = after;
            width = change.columns;
        }
        ring.append(rest, width);
        ring
    }

    pub(super) fn append(&mut self, text: &str, columns: Option<u32>) -> (usize, usize) {
        let len_utf16 = utf16_len(text);
        let chunk_from = self.output_length;
        self.output_length = self.output_length.saturating_add(len_utf16);
        if len_utf16 == 0 || text.is_empty() {
            return (chunk_from, self.output_length);
        }
        if let Some(cols) = columns.filter(|c| (MIN_TERMINAL_COLS..=MAX_TERMINAL_COLS).contains(c))
        {
            let should_push = self
                .column_changes
                .back()
                .is_none_or(|last| last.columns != Some(cols));
            if should_push {
                self.column_changes.push_back(TerminalColumnChange {
                    from_cursor: chunk_from,
                    columns: Some(cols),
                });
                while self.column_changes.len() > MAX_COLUMN_CHANGES {
                    self.column_changes.pop_front();
                }
            }
        }
        let mut remaining = text;
        while !remaining.is_empty() {
            if let (Some(last), Some(units)) = (self.chunks.back_mut(), self.chunk_utf16.back_mut())
            {
                let mut end = remaining.len().min(SCROLLBACK_BLOCK_BYTES - last.len());
                while !remaining.is_char_boundary(end) {
                    end -= 1;
                }
                if end > 0 {
                    let part = &remaining[..end];
                    last.push_str(part);
                    *units += utf16_len(part);
                    remaining = &remaining[end..];
                    continue;
                }
            }
            let mut end = remaining.len().min(SCROLLBACK_BLOCK_BYTES);
            while !remaining.is_char_boundary(end) {
                end -= 1;
            }
            let part = &remaining[..end];
            self.chunks.push_back(part.to_owned());
            self.chunk_utf16.push_back(utf16_len(part));
            remaining = &remaining[end..];
        }
        self.retained_chars = self.retained_chars.saturating_add(len_utf16);
        self.trim_to_max();
        (chunk_from, self.output_length)
    }

    fn trim_to_max(&mut self) {
        while self.retained_chars > self.max_chars {
            let excess = self.retained_chars - self.max_chars;
            let Some(front_utf16) = self.chunk_utf16.front().copied() else {
                break;
            };
            if front_utf16 <= excess {
                self.chunks.pop_front();
                self.chunk_utf16.pop_front();
                self.head_offset = 0;
                self.retained_chars = self.retained_chars.saturating_sub(front_utf16);
                self.from_cursor = self.from_cursor.saturating_add(front_utf16);
                continue;
            }
            let Some(front) = self.chunks.front() else {
                break;
            };
            let slice = &front[self.head_offset..];
            let mut dropped_utf16 = 0usize;
            let mut cut_byte = slice.len();
            for (idx, ch) in slice.char_indices() {
                if dropped_utf16 >= excess {
                    cut_byte = idx;
                    break;
                }
                dropped_utf16 += ch.len_utf16();
            }
            if cut_byte >= slice.len() {
                self.chunks.pop_front();
                self.chunk_utf16.pop_front();
                self.head_offset = 0;
                self.retained_chars = self.retained_chars.saturating_sub(front_utf16);
                self.from_cursor = self.from_cursor.saturating_add(front_utf16);
            } else {
                self.head_offset += cut_byte;
                if let Some(slot) = self.chunk_utf16.front_mut() {
                    *slot = slot.saturating_sub(dropped_utf16);
                }
                self.retained_chars = self.retained_chars.saturating_sub(dropped_utf16);
                self.from_cursor = self.from_cursor.saturating_add(dropped_utf16);
            }
            break;
        }
        if self.chunks.is_empty() {
            self.head_offset = 0;
        }
        while self
            .column_changes
            .get(1)
            .is_some_and(|next| next.from_cursor <= self.from_cursor)
        {
            self.column_changes.pop_front();
        }
        if let Some(first) = self.column_changes.front_mut()
            && first.from_cursor < self.from_cursor
        {
            first.from_cursor = self.from_cursor;
        }
    }

    pub(super) fn materialize(&self) -> String {
        let bytes = self.chunks.iter().map(String::len).sum::<usize>() - self.head_offset;
        let mut out = String::with_capacity(bytes);
        for (idx, chunk) in self.chunks.iter().enumerate() {
            if idx == 0 {
                if self.head_offset < chunk.len() {
                    out.push_str(&chunk[self.head_offset..]);
                }
            } else {
                out.push_str(chunk);
            }
        }
        out
    }

    pub(super) fn read_tail(
        &self,
        max_chars: usize,
    ) -> (usize, usize, String, Vec<TerminalColumnChange>) {
        if self.retained_chars <= max_chars {
            let changes = self.column_changes.iter().cloned().collect();
            return (
                self.from_cursor,
                self.output_length,
                self.materialize(),
                changes,
            );
        }
        let mut keep_units = 0usize;
        let mut pieces = Vec::new();
        for (idx, chunk) in self.chunks.iter().enumerate().rev() {
            let slice = if idx == 0 {
                &chunk[self.head_offset..]
            } else {
                chunk.as_str()
            };
            let units = self.chunk_utf16[idx];
            if units <= max_chars - keep_units {
                pieces.push(slice);
                keep_units += units;
                if keep_units == max_chars {
                    break;
                }
                continue;
            }
            let mut cut = slice.len();
            for (byte, ch) in slice.char_indices().rev() {
                let width = ch.len_utf16();
                if keep_units + width > max_chars {
                    break;
                }
                keep_units += width;
                cut = byte;
            }
            if cut < slice.len() {
                pieces.push(&slice[cut..]);
            }
            break;
        }
        let mut tail = String::with_capacity(pieces.iter().map(|piece| piece.len()).sum());
        for piece in pieces.iter().rev() {
            tail.push_str(piece);
        }
        let from = self.output_length.saturating_sub(keep_units);
        let changes = self.column_changes_in_range(from, self.output_length);
        (from, self.output_length, tail, changes)
    }

    fn column_changes_in_range(
        &self,
        from_cursor: usize,
        to_cursor: usize,
    ) -> Vec<TerminalColumnChange> {
        let mut out = Vec::new();
        let mut latest_before: Option<Option<u32>> = None;
        for change in &self.column_changes {
            if change.from_cursor <= from_cursor {
                latest_before = Some(change.columns);
            } else if change.from_cursor < to_cursor {
                if out.is_empty()
                    && let Some(cols) = latest_before
                {
                    out.push(TerminalColumnChange {
                        from_cursor,
                        columns: cols,
                    });
                }
                out.push(change.clone());
            }
        }
        if out.is_empty()
            && let Some(cols) = latest_before
            && to_cursor > from_cursor
        {
            out.push(TerminalColumnChange {
                from_cursor,
                columns: cols,
            });
        }
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn read_tail_copies_only_requested_suffix_across_blocks() {
        let mut ring = LiveScrollbackRing::new(100_000);
        ring.append(&"x".repeat(9000), Some(80));
        ring.append("😀ab", Some(90));
        let (from, to, tail, changes) = ring.read_tail(4);
        assert_eq!((from, to, tail.as_str()), (9000, 9004, "😀ab"));
        assert_eq!(changes.len(), 1);
        assert_eq!(ring.read_tail(5000).2, "x".repeat(4996) + "😀ab");
        assert_eq!(ring.read_tail(3).2, "ab");
        assert_eq!(ring.read_tail(1).2, "b");
        assert_eq!(ring.read_tail(0).2, "");
    }

    #[test]
    fn small_chunks_share_storage_and_preserve_tail() {
        let mut ring = LiveScrollbackRing::new(5000);
        for _ in 0..10000 {
            ring.append("x", None);
        }
        assert!(ring.chunks.len() <= 3);
        assert_eq!(ring.read_tail(5000).0, 5000);
        assert_eq!(ring.materialize(), "x".repeat(5000));
    }

    #[test]
    fn oversized_writes_do_not_retain_large_allocations() {
        let mut ring = LiveScrollbackRing::new(10);
        let text = "😀".repeat(100_000);
        ring.append(&text, None);
        assert_eq!(ring.materialize(), "😀".repeat(5));
        assert!(ring.chunks.iter().map(String::capacity).sum::<usize>() <= SCROLLBACK_BLOCK_BYTES);
        let mut decoder = Utf8StreamBuffer::default();
        assert_eq!(decoder.push(&vec![b'x'; 1_000_000]).len(), 1_000_000);
        assert!(decoder.pending.capacity() <= SCROLLBACK_BLOCK_BYTES);
    }

    #[test]
    fn complete_utf8_chunks_do_not_grow_the_pending_buffer() {
        let mut decoder = Utf8StreamBuffer::default();
        let text = "abc€".repeat(512);
        assert_eq!(decoder.push(text.as_bytes()), text);
        assert_eq!(decoder.pending.capacity(), 0);
    }

    #[test]
    fn restored_ring_keeps_the_saved_cursor_and_widths() {
        let changes = [TerminalColumnChange {
            from_cursor: 12,
            columns: Some(90),
        }];
        let mut ring = LiveScrollbackRing::restored(100, 14, "😀abcd", &changes);
        assert_eq!((ring.from_cursor, ring.output_length), (8, 14));
        assert_eq!(ring.materialize(), "😀abcd");
        assert_eq!(ring.append("e", Some(90)), (14, 15));
        let (_, _, _, widths) = ring.read_tail(100);
        assert_eq!(widths.len(), 1);
        assert_eq!((widths[0].from_cursor, widths[0].columns), (12, Some(90)));
    }

    #[test]
    fn held_bytes_are_reported_until_the_character_completes() {
        let mut decoder = Utf8StreamBuffer::default();
        decoder.push(&[b'a', 0xe2, 0x82]);
        assert_eq!(decoder.pending_len(), 2);
        decoder.push(&[0xac]);
        assert_eq!(decoder.pending_len(), 0);
    }

    #[test]
    fn split_and_invalid_utf8() {
        let mut decoder = Utf8StreamBuffer::default();
        assert_eq!(decoder.push(&[0xe2, 0x82]), "");
        assert_eq!(decoder.push(&[0xac, 0xff, b'x', 0xe2]), "\u{20ac}\u{fffd}x");
        assert_eq!(decoder.finish(), "\u{fffd}");
    }

    #[test]
    fn trims_utf16_without_splitting_surrogates() {
        let mut ring = LiveScrollbackRing::new(3);
        ring.append("a\u{1f600}", Some(80));
        ring.append("b", Some(90));
        let (from, to, text, changes) = ring.read_tail(3);
        assert_eq!((from, to, text.as_str()), (1, 4, "\u{1f600}b"));
        assert_eq!(changes.len(), 2);
    }
}
