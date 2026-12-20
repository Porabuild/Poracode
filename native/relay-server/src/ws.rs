//! Minimal RFC 6455 server framing for the relay, in the same spirit as
//! `native/hostd/src/ws.rs`: no extensions, masked client frames only,
//! fragmented messages reassembled, explicit close codes on violations.

use std::io::{self, Read, Write};
use std::net::TcpStream;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use crate::base64;
use crate::protocol::HeaderMap;

pub(crate) const OP_CONTINUATION: u8 = 0x0;
pub(crate) const OP_TEXT: u8 = 0x1;
pub(crate) const OP_BINARY: u8 = 0x2;
pub(crate) const OP_CLOSE: u8 = 0x8;
pub(crate) const OP_PING: u8 = 0x9;
pub(crate) const OP_PONG: u8 = 0xA;

const OP_MASK: u8 = 0x0f;
const FIN_MASK: u8 = 0x80;
const RSV_MASK: u8 = 0x70;
const WS_GUID: &str = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const CLOSE_PROTOCOL_ERROR: u16 = 1002;
const CLOSE_INVALID_PAYLOAD: u16 = 1007;
const CLOSE_MESSAGE_TOO_BIG: u16 = 1009;
const IO_POLL: Duration = Duration::from_millis(250);

#[derive(Debug)]
pub(crate) enum Message {
    Text(String),
    Binary(Vec<u8>),
    Ping(Vec<u8>),
    Pong,
    Close(Option<u16>, String),
}

#[derive(Debug)]
pub(crate) enum ReadOutcome {
    Message(Message),
    Timeout,
    Closed,
    ProtocolError(u16),
}

pub(crate) fn header_has_token(headers: &HeaderMap, name: &str, token: &str) -> bool {
    headers.get(name).is_some_and(|value| {
        value
            .split(',')
            .any(|part| part.trim().eq_ignore_ascii_case(token))
    })
}

pub(crate) fn is_websocket_upgrade(headers: &HeaderMap) -> bool {
    headers
        .get("upgrade")
        .is_some_and(|value| value.trim().eq_ignore_ascii_case("websocket"))
        && header_has_token(headers, "connection", "upgrade")
}

/// A `Sec-WebSocket-Key` must decode to exactly 16 bytes.
pub(crate) fn valid_key(key: &str) -> bool {
    base64::decode(key).is_some_and(|bytes| bytes.len() == 16)
}

pub(crate) fn accept_key(key: &str) -> String {
    let mut input = String::with_capacity(key.len() + WS_GUID.len());
    input.push_str(key);
    input.push_str(WS_GUID);
    base64::encode(&base64::sha1(input.as_bytes()))
}

pub(crate) fn handshake_response(key: &str) -> String {
    format!(
        "HTTP/1.1 101 Switching Protocols\r\n\
         Upgrade: websocket\r\n\
         Connection: Upgrade\r\n\
         Sec-WebSocket-Accept: {}\r\n\
         \r\n",
        accept_key(key)
    )
}

pub(crate) fn encode_frame(opcode: u8, payload: &[u8]) -> Vec<u8> {
    let mut frame = Vec::with_capacity(payload.len() + 10);
    frame.push(FIN_MASK | opcode);
    if payload.len() < 126 {
        #[allow(clippy::cast_possible_truncation)]
        frame.push(payload.len() as u8);
    } else if payload.len() <= u16::MAX as usize {
        frame.push(126);
        #[allow(clippy::cast_possible_truncation)]
        frame.extend_from_slice(&(payload.len() as u16).to_be_bytes());
    } else {
        frame.push(127);
        frame.extend_from_slice(&(payload.len() as u64).to_be_bytes());
    }
    frame.extend_from_slice(payload);
    frame
}

pub(crate) fn encode_close(code: Option<u16>, reason: &str) -> Vec<u8> {
    // Close statuses on the wire are restricted (RFC 6455 §7.4); echoing an
    // invalid peer code (e.g. 1005/1006) would itself be a protocol error.
    let valid_code = code.filter(|code| matches!(code, 1000..=1003 | 1007..=1014 | 3000..=4999));
    let mut payload = Vec::with_capacity(125);
    if let Some(code) = valid_code {
        payload.extend_from_slice(&code.to_be_bytes());
        let mut end = reason.len().min(123);
        while end > 0 && !reason.is_char_boundary(end) {
            end -= 1;
        }
        payload.extend_from_slice(&reason.as_bytes()[..end]);
    }
    encode_frame(OP_CLOSE, &payload)
}

pub(crate) struct WsWriter {
    stream: TcpStream,
}

impl WsWriter {
    pub(crate) fn new(stream: TcpStream) -> Self {
        Self { stream }
    }

    pub(crate) fn write_raw(&mut self, bytes: &[u8]) -> io::Result<()> {
        self.stream.write_all(bytes)?;
        self.stream.flush()
    }

    pub(crate) fn write_frame(&mut self, opcode: u8, payload: &[u8]) -> io::Result<()> {
        self.write_raw(&encode_frame(opcode, payload))
    }

    pub(crate) fn ping(&mut self, payload: &[u8]) -> io::Result<()> {
        self.write_frame(OP_PING, payload)
    }

    pub(crate) fn shutdown(&self) {
        let _ = self.stream.shutdown(std::net::Shutdown::Both);
    }
}

pub(crate) struct WsReader {
    stream: TcpStream,
    buffer: Vec<u8>,
    position: usize,
    /// In-progress fragmented message; a control frame may arrive between
    /// fragments and must not discard them.
    fragment_opcode: Option<u8>,
    fragment_data: Vec<u8>,
}

impl WsReader {
    pub(crate) fn new(stream: TcpStream, leftover: Vec<u8>) -> Self {
        let _ = stream.set_read_timeout(Some(IO_POLL));
        Self {
            stream,
            buffer: leftover,
            position: 0,
            fragment_opcode: None,
            fragment_data: Vec::new(),
        }
    }

    pub(crate) fn read_message(
        &mut self,
        idle: Duration,
        max_message: usize,
        shutdown: &AtomicBool,
    ) -> ReadOutcome {
        let idle = idle.max(IO_POLL);
        let mut deadline = Instant::now() + idle;
        loop {
            let mut head = [0u8; 2];
            match self.read_exact(&mut head, &mut deadline, shutdown) {
                ReadStatus::Ok => {}
                ReadStatus::Timeout => return ReadOutcome::Timeout,
                ReadStatus::Closed => return ReadOutcome::Closed,
                ReadStatus::Error => return ReadOutcome::Closed,
            }
            let fin = head[0] & FIN_MASK != 0;
            let opcode = head[0] & OP_MASK;
            if head[0] & RSV_MASK != 0
                || !matches!(
                    opcode,
                    OP_CONTINUATION | OP_TEXT | OP_BINARY | OP_CLOSE | OP_PING | OP_PONG
                )
            {
                return ReadOutcome::ProtocolError(CLOSE_PROTOCOL_ERROR);
            }
            let masked = head[1] & 0x80 != 0;
            let mut length = u64::from(head[1] & 0x7f);
            // Once a frame started, finish it even if the peer is slow; the
            // idle timeout applies between messages, not mid-frame.
            deadline = Instant::now() + Duration::from_secs(30);
            if length == 126 {
                let mut extended = [0u8; 2];
                match self.read_exact(&mut extended, &mut deadline, shutdown) {
                    ReadStatus::Ok => {}
                    ReadStatus::Timeout => return ReadOutcome::Timeout,
                    ReadStatus::Closed | ReadStatus::Error => return ReadOutcome::Closed,
                }
                length = u64::from(u16::from_be_bytes(extended));
            } else if length == 127 {
                let mut extended = [0u8; 8];
                match self.read_exact(&mut extended, &mut deadline, shutdown) {
                    ReadStatus::Ok => {}
                    ReadStatus::Timeout => return ReadOutcome::Timeout,
                    ReadStatus::Closed | ReadStatus::Error => return ReadOutcome::Closed,
                }
                length = u64::from_be_bytes(extended);
            }
            if opcode >= OP_CLOSE && (!fin || length > 125) {
                return ReadOutcome::ProtocolError(CLOSE_PROTOCOL_ERROR);
            }
            if !masked {
                return ReadOutcome::ProtocolError(CLOSE_PROTOCOL_ERROR);
            }
            let mut mask_key = [0u8; 4];
            if !matches!(
                self.read_exact(&mut mask_key, &mut deadline, shutdown),
                ReadStatus::Ok
            ) {
                return ReadOutcome::Closed;
            }
            let Ok(length) = usize::try_from(length) else {
                return ReadOutcome::ProtocolError(CLOSE_MESSAGE_TOO_BIG);
            };
            if length > max_message.saturating_sub(self.fragment_data.len()) {
                return ReadOutcome::ProtocolError(CLOSE_MESSAGE_TOO_BIG);
            }
            let mut payload = vec![0u8; length];
            if length > 0
                && !matches!(
                    self.read_exact(&mut payload, &mut deadline, shutdown),
                    ReadStatus::Ok
                )
            {
                return ReadOutcome::Closed;
            }
            for (index, byte) in payload.iter_mut().enumerate() {
                *byte ^= mask_key[index % 4];
            }
            match opcode {
                OP_CLOSE => {
                    let code = if payload.len() >= 2 {
                        Some(u16::from_be_bytes([payload[0], payload[1]]))
                    } else {
                        None
                    };
                    let reason = payload
                        .get(2..)
                        .map(|bytes| String::from_utf8_lossy(bytes).into_owned())
                        .unwrap_or_default();
                    return ReadOutcome::Message(Message::Close(code, reason));
                }
                OP_PING => return ReadOutcome::Message(Message::Ping(payload)),
                OP_PONG => return ReadOutcome::Message(Message::Pong),
                OP_TEXT | OP_BINARY => {
                    if self.fragment_opcode.is_some() {
                        return ReadOutcome::ProtocolError(CLOSE_PROTOCOL_ERROR);
                    }
                    if fin {
                        return finish_message(opcode, payload);
                    }
                    self.fragment_opcode = Some(opcode);
                    self.fragment_data = payload;
                }
                OP_CONTINUATION => {
                    let Some(start_opcode) = self.fragment_opcode else {
                        return ReadOutcome::ProtocolError(CLOSE_PROTOCOL_ERROR);
                    };
                    self.fragment_data.extend_from_slice(&payload);
                    if self.fragment_data.len() > max_message {
                        return ReadOutcome::ProtocolError(CLOSE_MESSAGE_TOO_BIG);
                    }
                    if fin {
                        self.fragment_opcode = None;
                        return finish_message(
                            start_opcode,
                            std::mem::take(&mut self.fragment_data),
                        );
                    }
                }
                _ => return ReadOutcome::ProtocolError(CLOSE_PROTOCOL_ERROR),
            }
            // A finished frame delivers its message immediately; a fragment
            // continues with the idle deadline reset per frame.
            deadline = Instant::now() + idle;
        }
    }

    fn read_exact(
        &mut self,
        out: &mut [u8],
        deadline: &mut Instant,
        shutdown: &AtomicBool,
    ) -> ReadStatus {
        let mut filled = 0;
        while filled < out.len() {
            if shutdown.load(Ordering::SeqCst) {
                return ReadStatus::Closed;
            }
            if self.position < self.buffer.len() {
                let take = (self.buffer.len() - self.position).min(out.len() - filled);
                out[filled..filled + take]
                    .copy_from_slice(&self.buffer[self.position..self.position + take]);
                self.position += take;
                filled += take;
                if self.position >= self.buffer.len() {
                    self.buffer.clear();
                    self.position = 0;
                }
                continue;
            }
            if Instant::now() >= *deadline {
                return ReadStatus::Timeout;
            }
            let mut chunk = [0u8; 8192];
            match self.stream.read(&mut chunk) {
                Ok(0) => return ReadStatus::Closed,
                Ok(count) => {
                    self.buffer.extend_from_slice(&chunk[..count]);
                    self.position = 0;
                }
                Err(error)
                    if error.kind() == io::ErrorKind::WouldBlock
                        || error.kind() == io::ErrorKind::TimedOut =>
                {
                    if Instant::now() >= *deadline {
                        return ReadStatus::Timeout;
                    }
                }
                Err(_) => return ReadStatus::Error,
            }
        }
        *deadline = Instant::now() + Duration::from_secs(30);
        ReadStatus::Ok
    }
}

fn finish_message(opcode: u8, payload: Vec<u8>) -> ReadOutcome {
    if opcode == OP_TEXT {
        match String::from_utf8(payload) {
            Ok(text) => ReadOutcome::Message(Message::Text(text)),
            Err(_) => ReadOutcome::ProtocolError(CLOSE_INVALID_PAYLOAD),
        }
    } else {
        ReadOutcome::Message(Message::Binary(payload))
    }
}

enum ReadStatus {
    Ok,
    Timeout,
    Closed,
    Error,
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;

    #[test]
    fn accept_key_matches_the_rfc_example() {
        assert_eq!(
            accept_key("dGhlIHNhbXBsZSBub25jZQ=="),
            "s3pPLMBiTxaQ9kYGzzhZRbK+xOo="
        );
        assert!(valid_key("dGhlIHNhbXBsZSBub25jZQ=="));
        assert!(!valid_key("not-base64"));
        assert!(!valid_key("Zm9v"));
    }

    #[test]
    fn encodes_small_medium_and_large_frames() {
        let small = encode_frame(OP_TEXT, b"hi");
        assert_eq!(small, vec![0x81, 0x02, b'h', b'i']);
        let medium = encode_frame(OP_BINARY, &[0u8; 126]);
        assert_eq!(&medium[..4], &[0x82, 126, 0, 126]);
        let large = encode_frame(OP_BINARY, &[0u8; 65536]);
        assert_eq!(&large[..10], &[0x82, 127, 0, 0, 0, 0, 0, 1, 0, 0]);
    }

    #[test]
    fn close_payload_carries_code_and_reason() {
        let frame = encode_close(Some(1009), RELAY_REASON);
        assert_eq!(frame[0], 0x88);
        assert_eq!(frame[1] as usize, 2 + RELAY_REASON.len());
        assert_eq!(&frame[2..4], &1009u16.to_be_bytes());
        let empty = encode_close(None, "ignored");
        assert_eq!(empty, vec![0x88, 0x00]);
        // Reserved/unknown close codes are dropped rather than echoed.
        assert_eq!(encode_close(Some(1006), "x"), vec![0x88, 0x00]);
        assert_eq!(encode_close(Some(0), "x"), vec![0x88, 0x00]);
        assert_eq!(encode_close(Some(1000), "ok")[1], 4);
    }

    #[test]
    fn recognizes_upgrade_headers_case_insensitively() {
        let mut headers = HeaderMap::new();
        headers.insert("upgrade".to_owned(), "WebSocket".to_owned());
        headers.insert("connection".to_owned(), "keep-alive, Upgrade".to_owned());
        assert!(is_websocket_upgrade(&headers));
        headers.insert("connection".to_owned(), "keep-alive".to_owned());
        assert!(!is_websocket_upgrade(&headers));
    }

    const RELAY_REASON: &str = "payload too large";
}
