//! Bounds for framed payloads and the length-prefixed binary frame format.
//!
//! Wire layout: `[u32 BE payload_len][u8 frame_kind][payload bytes]`.
//!
//! - [`FRAME_KIND_JSON`]: the payload is UTF-8 JSON control text.
//! - [`FRAME_KIND_PTY_OUTPUT`]: the payload is
//!   `[u32 BE exec_id_len][exec_id UTF-8][u64 BE from_byte][u64 BE to_byte][raw PTY bytes]`.
//!
//! [`FrameLimit`] bounds the payload length (everything after the frame kind),
//! so a decoder can reject an oversized frame as soon as its header arrives.

use std::fmt;

pub const FRAME_KIND_JSON: u8 = 0x01;
pub const FRAME_KIND_PTY_OUTPUT: u8 = 0x02;
/// `u32` payload length plus the frame-kind byte.
pub const FRAME_HEADER_BYTES: usize = 5;
/// `u32` execution-id length plus the two `u64` byte cursors.
const PTY_OUTPUT_HEADER_BYTES: usize = 4 + 8 + 8;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct FrameLimit {
    max_bytes: usize,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct FrameTooLarge {
    pub actual: usize,
    pub maximum: usize,
}

impl FrameLimit {
    pub const fn new(max_bytes: usize) -> Self {
        Self { max_bytes }
    }

    pub const fn max_bytes(self) -> usize {
        self.max_bytes
    }

    pub const fn validate(self, length: usize) -> Result<(), FrameTooLarge> {
        if length <= self.max_bytes {
            Ok(())
        } else {
            Err(FrameTooLarge {
                actual: length,
                maximum: self.max_bytes,
            })
        }
    }
}

impl fmt::Display for FrameTooLarge {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(
            f,
            "frame payload of {} bytes exceeds the {}-byte limit",
            self.actual, self.maximum
        )
    }
}

impl std::error::Error for FrameTooLarge {}

/// One decoded frame. Payloads borrow the decoder buffer; nothing is copied.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Frame<'a> {
    Json(&'a [u8]),
    PtyOutput(PtyOutput<'a>),
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct PtyOutput<'a> {
    pub exec_id: &'a str,
    pub from_byte: u64,
    pub to_byte: u64,
    pub data: &'a [u8],
}

impl Frame<'_> {
    pub fn kind(self) -> u8 {
        match self {
            Self::Json(_) => FRAME_KIND_JSON,
            Self::PtyOutput(_) => FRAME_KIND_PTY_OUTPUT,
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum FrameError {
    TooLarge(FrameTooLarge),
    Malformed(&'static str),
}

impl From<FrameTooLarge> for FrameError {
    fn from(value: FrameTooLarge) -> Self {
        Self::TooLarge(value)
    }
}

impl fmt::Display for FrameError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::TooLarge(error) => error.fmt(f),
            Self::Malformed(detail) => write!(f, "malformed frame: {detail}"),
        }
    }
}

impl std::error::Error for FrameError {}

fn payload_length(limit: FrameLimit, length: usize) -> Result<u32, FrameError> {
    limit.validate(length)?;
    u32::try_from(length).map_err(|_| {
        FrameError::TooLarge(FrameTooLarge {
            actual: length,
            maximum: u32::MAX as usize,
        })
    })
}

fn start_frame(limit: FrameLimit, payload: usize) -> Result<Vec<u8>, FrameError> {
    let payload = payload_length(limit, payload)?;
    let mut frame = Vec::with_capacity(FRAME_HEADER_BYTES + payload as usize);
    frame.extend_from_slice(&payload.to_be_bytes());
    Ok(frame)
}

/// Encode a UTF-8 JSON control payload as one binary frame.
pub fn encode_json_frame(limit: FrameLimit, json: &[u8]) -> Result<Vec<u8>, FrameError> {
    let mut frame = start_frame(limit, json.len())?;
    frame.push(FRAME_KIND_JSON);
    frame.extend_from_slice(json);
    Ok(frame)
}

/// Encode one raw PTY output chunk as one binary frame.
pub fn encode_pty_output_frame(
    limit: FrameLimit,
    exec_id: &str,
    from_byte: u64,
    to_byte: u64,
    data: &[u8],
) -> Result<Vec<u8>, FrameError> {
    let id = exec_id.as_bytes();
    if id.is_empty() {
        return Err(FrameError::Malformed("execution id is empty"));
    }
    let id_len =
        u32::try_from(id.len()).map_err(|_| FrameError::Malformed("execution id is too long"))?;
    let span = to_byte
        .checked_sub(from_byte)
        .ok_or(FrameError::Malformed("byte cursors are reversed"))?;
    let length =
        u64::try_from(data.len()).map_err(|_| FrameError::Malformed("output is too long"))?;
    if span != length {
        return Err(FrameError::Malformed(
            "byte cursor range differs from its output length",
        ));
    }
    let payload = PTY_OUTPUT_HEADER_BYTES
        .checked_add(id.len())
        .and_then(|length| length.checked_add(data.len()))
        .ok_or(FrameError::Malformed("payload length overflows"))?;
    let mut frame = start_frame(limit, payload)?;
    frame.push(FRAME_KIND_PTY_OUTPUT);
    frame.extend_from_slice(&id_len.to_be_bytes());
    frame.extend_from_slice(id);
    frame.extend_from_slice(&from_byte.to_be_bytes());
    frame.extend_from_slice(&to_byte.to_be_bytes());
    frame.extend_from_slice(data);
    Ok(frame)
}

/// Decode the first frame in `bytes`.
///
/// Returns `Ok(None)` when the buffer holds only part of a frame. The second
/// tuple element is the number of bytes the frame occupies.
pub fn decode_frame(
    limit: FrameLimit,
    bytes: &[u8],
) -> Result<Option<(Frame<'_>, usize)>, FrameError> {
    if bytes.len() < FRAME_HEADER_BYTES {
        return Ok(None);
    }
    let payload_len = u32::from_be_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]) as usize;
    limit.validate(payload_len)?;
    let total = FRAME_HEADER_BYTES + payload_len;
    if bytes.len() < total {
        return Ok(None);
    }
    let payload = &bytes[FRAME_HEADER_BYTES..total];
    let frame = match bytes[4] {
        FRAME_KIND_JSON => Frame::Json(payload),
        FRAME_KIND_PTY_OUTPUT => Frame::PtyOutput(decode_pty_output(payload)?),
        _ => return Err(FrameError::Malformed("unknown frame kind")),
    };
    Ok(Some((frame, total)))
}

fn decode_pty_output(payload: &[u8]) -> Result<PtyOutput<'_>, FrameError> {
    if payload.len() < PTY_OUTPUT_HEADER_BYTES {
        return Err(FrameError::Malformed("PTY output header is truncated"));
    }
    let id_len = u32::from_be_bytes([payload[0], payload[1], payload[2], payload[3]]) as usize;
    let cursors = 4usize
        .checked_add(id_len)
        .ok_or(FrameError::Malformed("execution id length overflows"))?;
    let data_at = cursors
        .checked_add(16)
        .ok_or(FrameError::Malformed("PTY output header overflows"))?;
    if payload.len() < data_at {
        return Err(FrameError::Malformed("PTY output header is truncated"));
    }
    let exec_id = std::str::from_utf8(&payload[4..cursors])
        .map_err(|_| FrameError::Malformed("execution id is not UTF-8"))?;
    let from_byte = u64::from_be_bytes(
        payload[cursors..cursors + 8]
            .try_into()
            .map_err(|_| FrameError::Malformed("byte cursor is truncated"))?,
    );
    let to_byte = u64::from_be_bytes(
        payload[cursors + 8..data_at]
            .try_into()
            .map_err(|_| FrameError::Malformed("byte cursor is truncated"))?,
    );
    let data = &payload[data_at..];
    let span = to_byte
        .checked_sub(from_byte)
        .ok_or(FrameError::Malformed("byte cursors are reversed"))?;
    if span != data.len() as u64 {
        return Err(FrameError::Malformed(
            "byte cursor range differs from its output length",
        ));
    }
    Ok(PtyOutput {
        exec_id,
        from_byte,
        to_byte,
        data,
    })
}

/// Streaming decoder for arbitrarily split reads. Each call to [`Self::next`]
/// consumes the frame it returns, so the caller keeps only the incomplete tail.
#[derive(Clone, Debug)]
pub struct FrameDecoder {
    limit: FrameLimit,
    buffer: Vec<u8>,
    start: usize,
}

impl FrameDecoder {
    pub const fn new(limit: FrameLimit) -> Self {
        Self {
            limit,
            buffer: Vec::new(),
            start: 0,
        }
    }

    pub const fn limit(&self) -> FrameLimit {
        self.limit
    }

    /// Number of buffered bytes not yet returned by [`Self::next`].
    pub fn buffered_len(&self) -> usize {
        self.buffer.len() - self.start
    }

    /// Append bytes read from the transport.
    pub fn push(&mut self, bytes: &[u8]) {
        if self.start > 0 {
            self.buffer.drain(..self.start);
            self.start = 0;
        }
        self.buffer.extend_from_slice(bytes);
    }

    /// Decode and consume the next complete frame.
    #[allow(clippy::should_implement_trait)]
    pub fn next(&mut self) -> Result<Option<Frame<'_>>, FrameError> {
        let Some((frame, consumed)) = decode_frame(self.limit, &self.buffer[self.start..])? else {
            return Ok(None);
        };
        self.start += consumed;
        Ok(Some(frame))
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;

    const LIMIT: FrameLimit = FrameLimit::new(1024);

    #[test]
    fn limit_includes_the_maximum() {
        let limit = FrameLimit::new(4);
        assert_eq!(limit.validate(0), Ok(()));
        assert_eq!(limit.validate(4), Ok(()));
        assert_eq!(
            limit.validate(5),
            Err(FrameTooLarge {
                actual: 5,
                maximum: 4
            })
        );
    }

    #[test]
    fn json_frames_round_trip() {
        let json = br#"{"type":"opened","v":5}"#;
        let wire = encode_json_frame(LIMIT, json).unwrap();
        assert_eq!(&wire[..4], &(json.len() as u32).to_be_bytes());
        assert_eq!(wire[4], FRAME_KIND_JSON);
        let (frame, consumed) = decode_frame(LIMIT, &wire).unwrap().unwrap();
        assert_eq!(consumed, wire.len());
        assert_eq!(frame, Frame::Json(json));
        assert_eq!(frame.kind(), FRAME_KIND_JSON);
    }

    #[test]
    fn pty_frames_round_trip_raw_bytes_and_cursors() {
        let data: Vec<u8> = vec![0xff, 0x00, 0x1b, b'[', b'3', b'2', b'm', 0xc3, 0xa9];
        let wire = encode_pty_output_frame(LIMIT, "gen-1", 41, 50, &data).unwrap();
        let (frame, consumed) = decode_frame(LIMIT, &wire).unwrap().unwrap();
        assert_eq!(consumed, wire.len());
        match frame {
            Frame::PtyOutput(output) => {
                assert_eq!(output.exec_id, "gen-1");
                assert_eq!((output.from_byte, output.to_byte), (41, 50));
                assert_eq!(output.data, data);
            }
            Frame::Json(_) => assert_eq!(frame.kind(), FRAME_KIND_PTY_OUTPUT),
        }
    }

    #[test]
    fn mismatched_cursors_are_refused_on_encode_and_decode() {
        assert_eq!(
            encode_pty_output_frame(LIMIT, "gen", 0, 3, b"ab"),
            Err(FrameError::Malformed(
                "byte cursor range differs from its output length"
            ))
        );
        let mut wire = encode_pty_output_frame(LIMIT, "gen", 0, 2, b"ab").unwrap();
        // Cursors start after the frame header, execution-id length and id.
        let at = FRAME_HEADER_BYTES + 4 + 3;
        wire[at + 15] = 1;
        assert_eq!(
            decode_frame(LIMIT, &wire),
            Err(FrameError::Malformed(
                "byte cursor range differs from its output length"
            ))
        );
        assert_eq!(
            encode_pty_output_frame(LIMIT, "", 0, 0, b""),
            Err(FrameError::Malformed("execution id is empty"))
        );
        assert_eq!(
            encode_pty_output_frame(LIMIT, "gen", 2, 1, b""),
            Err(FrameError::Malformed("byte cursors are reversed"))
        );
    }

    #[test]
    fn the_limit_applies_to_payloads_not_the_header() {
        let limit = FrameLimit::new(8);
        assert!(encode_json_frame(limit, &[b'x'; 8]).is_ok());
        assert_eq!(
            encode_json_frame(limit, &[b'x'; 9]),
            Err(FrameError::TooLarge(FrameTooLarge {
                actual: 9,
                maximum: 8
            }))
        );
        // The PTY payload includes the execution-id and cursor header.
        assert_eq!(
            encode_pty_output_frame(limit, "gen", 0, 0, b""),
            Err(FrameError::TooLarge(FrameTooLarge {
                actual: 23,
                maximum: 8
            }))
        );
        // A declared length above the limit is refused before the body arrives.
        let mut header = 9u32.to_be_bytes().to_vec();
        header.push(FRAME_KIND_JSON);
        assert_eq!(
            decode_frame(limit, &header),
            Err(FrameError::TooLarge(FrameTooLarge {
                actual: 9,
                maximum: 8
            }))
        );
    }

    #[test]
    fn decode_waits_for_the_whole_frame() {
        let wire = encode_json_frame(LIMIT, br#"{"a":1}"#).unwrap();
        for cut in 0..wire.len() {
            assert_eq!(decode_frame(LIMIT, &wire[..cut]).unwrap(), None);
        }
        assert!(decode_frame(LIMIT, &wire).unwrap().is_some());
    }

    #[test]
    fn decoder_handles_partial_reads_and_multiple_frames() {
        let first = encode_json_frame(LIMIT, br#"{"type":"opened"}"#).unwrap();
        let second = encode_pty_output_frame(LIMIT, "gen-2", 0, 4, b"\x00\x01\xfe\xff").unwrap();
        let third = encode_json_frame(LIMIT, br#"{"type":"retired"}"#).unwrap();
        let mut all = Vec::new();
        all.extend_from_slice(&first);
        all.extend_from_slice(&second);
        all.extend_from_slice(&third);
        let mut decoder = FrameDecoder::new(LIMIT);
        for chunk in all.chunks(3) {
            decoder.push(chunk);
            while let Some(frame) = decoder.next().unwrap() {
                match frame {
                    Frame::Json(payload) => assert!(payload.starts_with(b"{\"type\"")),
                    Frame::PtyOutput(output) => {
                        assert_eq!(output.exec_id, "gen-2");
                        assert_eq!(output.data, b"\x00\x01\xfe\xff");
                    }
                }
            }
        }
        assert_eq!(decoder.buffered_len(), 0);

        // One frame split byte by byte, then a trailing partial frame.
        let mut decoder = FrameDecoder::new(LIMIT);
        for byte in first.iter() {
            decoder.push(std::slice::from_ref(byte));
            let frame = decoder.next().unwrap();
            if byte == first.last().unwrap() {
                assert!(matches!(frame, Some(Frame::Json(_))));
            } else {
                assert_eq!(frame, None);
            }
        }
        decoder.push(&second[..second.len() - 1]);
        assert_eq!(decoder.next().unwrap(), None);
        assert!(decoder.buffered_len() > 0);
        decoder.push(&second[second.len() - 1..]);
        assert!(matches!(decoder.next().unwrap(), Some(Frame::PtyOutput(_))));
    }

    #[test]
    fn decoder_preserves_earlier_frames_when_a_later_one_is_malformed() {
        let good = encode_json_frame(LIMIT, b"{}").unwrap();
        let mut bad = good.clone();
        bad[4] = 0x7f;
        let mut bytes = good.clone();
        bytes.extend_from_slice(&bad);
        let mut decoder = FrameDecoder::new(LIMIT);
        decoder.push(&bytes);
        assert_eq!(decoder.next().unwrap(), Some(Frame::Json(b"{}")));
        assert_eq!(
            decoder.next(),
            Err(FrameError::Malformed("unknown frame kind"))
        );
    }
}
