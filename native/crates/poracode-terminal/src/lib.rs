//! Offset types for terminal byte streams and UTF-16 text consumers.

#[derive(Clone, Copy, Debug, Default, Eq, Ord, PartialEq, PartialOrd)]
pub struct ByteOffset(pub usize);

#[derive(Clone, Copy, Debug, Default, Eq, Ord, PartialEq, PartialOrd)]
pub struct Utf16Offset(pub usize);

/// Independent positions in a raw byte stream and its decoded UTF-16 output.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub struct TextCursor {
    pub bytes: ByteOffset,
    pub utf16: Utf16Offset,
}

impl TextCursor {
    /// Advance by the consumed byte count and produced UTF-16 code units.
    /// Units need not form valid Unicode scalar values.
    pub fn checked_advance(self, byte_len: usize, units: &[u16]) -> Option<Self> {
        Some(Self {
            bytes: ByteOffset(self.bytes.0.checked_add(byte_len)?),
            utf16: Utf16Offset(self.utf16.0.checked_add(units.len())?),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn advances_raw_bytes_and_arbitrary_utf16_units_independently() {
        let cursor = TextCursor::default().checked_advance(7, &[b'a' as u16, 0xd83d, 0xde00, 0xe9]);
        assert_eq!(
            cursor,
            Some(TextCursor {
                bytes: ByteOffset(7),
                utf16: Utf16Offset(4)
            })
        );
        assert_eq!(
            cursor.and_then(|value| value.checked_advance(1, &[0xd800, 0x61, 0xdc00])),
            Some(TextCursor {
                bytes: ByteOffset(8),
                utf16: Utf16Offset(7)
            })
        );
        assert_eq!(
            TextCursor::default().checked_advance(3, &[]),
            Some(TextCursor {
                bytes: ByteOffset(3),
                utf16: Utf16Offset(0)
            })
        );
    }

    #[test]
    fn rejects_offset_overflow() {
        let cursor = TextCursor {
            bytes: ByteOffset(usize::MAX),
            utf16: Utf16Offset(0),
        };
        assert_eq!(cursor.checked_advance(1, &[]), None);
        let cursor = TextCursor {
            bytes: ByteOffset(0),
            utf16: Utf16Offset(usize::MAX),
        };
        assert_eq!(cursor.checked_advance(0, &[0xd800]), None);
    }
}
