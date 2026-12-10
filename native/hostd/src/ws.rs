//! Minimal RFC 6455 WebSocket endpoint for `poracode-hostd` (`GET /ws`).
//!
//! The upgrade is validated and the single-use ticket consumed by the HTTP
//! layer before this module runs; here we answer `101 Switching Protocols`
//! with `Sec-WebSocket-Accept` computed by a small pure-Rust SHA-1 (no new
//! crates), immediately send `{"type":"ready","seq":0}`, then serve masked
//! client frames on the connection's thread: text `{"type":"ping"}` gets
//! `{"type":"pong","receivedAt":<ms>}` (echoing `id`/`sentAt` when present),
//! WS Ping gets a Pong echo, and Close ends cleanly. Frames with RSV bits or
//! unknown opcodes close with 1002.

use std::io::{Read, Write};
use std::net::TcpStream;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::json;

const WS_GUID: &str = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

const OP_CONTINUATION: u8 = 0x0;
const OP_TEXT: u8 = 0x1;
const OP_BINARY: u8 = 0x2;
const OP_CLOSE: u8 = 0x8;
const OP_PING: u8 = 0x9;
const OP_PONG: u8 = 0xA;

/// Close code for protocol violations (RFC 6455 §7.1).
const CLOSE_PROTOCOL_ERROR: u16 = 1002;
/// Close code for a message that violates its data type (invalid UTF-8).
const CLOSE_INVALID_PAYLOAD: u16 = 1007;
/// Close code for a message too large to process.
const CLOSE_MESSAGE_TOO_BIG: u16 = 1009;
/// Close code for endpoint shutdown (going away).
const CLOSE_GOING_AWAY: u16 = 1001;
/// Cumulative cap on one (possibly fragmented) client message.
const MAX_MESSAGE_BYTES: usize = 16 * 1024 * 1024;
/// Read poll interval while checking the shutdown flag.
const READ_POLL_MS: u64 = 250;
/// RSV1..RSV3 bits in the first frame byte (no extension is negotiated).
const RSV_MASK: u8 = 0x70;

/// One reserved slot in the server-wide upgraded-connection count. The HTTP
/// dispatcher acquires it before consuming a ticket, so concurrent upgrades
/// cannot over-admit; dropping the guard (every exit path) releases it.
pub(crate) struct WsReservation {
    active: Arc<AtomicU64>,
}

impl WsReservation {
    /// Atomically reserve a slot when the active count is below `max`.
    pub(crate) fn try_acquire(active: &Arc<AtomicU64>, max: u64) -> Option<Self> {
        loop {
            let current = active.load(Ordering::SeqCst);
            if current >= max {
                return None;
            }
            if active
                .compare_exchange(current, current + 1, Ordering::SeqCst, Ordering::SeqCst)
                .is_ok()
            {
                return Some(WsReservation {
                    active: Arc::clone(active),
                });
            }
        }
    }
}

impl Drop for WsReservation {
    fn drop(&mut self) {
        self.active.fetch_sub(1, Ordering::SeqCst);
    }
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| u64::try_from(duration.as_millis()).unwrap_or(u64::MAX))
        .unwrap_or(0)
}

/// `Sec-WebSocket-Accept` for a client `Sec-WebSocket-Key` (RFC 6455 §4.2.2).
pub fn compute_accept(key: &str) -> String {
    let mut input = String::with_capacity(key.len() + WS_GUID.len());
    input.push_str(key);
    input.push_str(WS_GUID);
    let digest = sha1(input.as_bytes());
    base64_encode(&digest)
}

/// Run the upgraded connection to completion. `_reservation` already holds one
/// active-connection slot (acquired by the HTTP dispatcher); it is released on
/// every exit path, including a failed handshake write, Close, EOF, error, or
/// `shutdown` (answered with a 1001 Close so the handler thread exits).
pub(crate) fn serve_connection(
    mut stream: TcpStream,
    leftover: Vec<u8>,
    key: &str,
    _reservation: WsReservation,
    shutdown: &AtomicBool,
) {
    let accept = compute_accept(key);
    let handshake = format!(
        "HTTP/1.1 101 Switching Protocols\r\n\
         Upgrade: websocket\r\n\
         Connection: Upgrade\r\n\
         Sec-WebSocket-Accept: {accept}\r\n\
         \r\n"
    );
    if stream.write_all(handshake.as_bytes()).is_err() {
        return;
    }
    let _ = stream.flush();
    let _ = stream.set_nonblocking(false);
    let _ = stream.set_read_timeout(Some(std::time::Duration::from_millis(READ_POLL_MS)));
    let _ = stream.set_write_timeout(Some(std::time::Duration::from_secs(30)));
    let mut reader = FrameReader {
        stream,
        buffer: leftover,
        pos: 0,
    };
    let _ = write_text_frame(
        &mut reader.stream,
        &json!({"type": "ready", "seq": 0}).to_string(),
    );
    let mut fragment_opcode: Option<u8> = None;
    let mut fragment_data: Vec<u8> = Vec::new();
    'outer: loop {
        if shutdown.load(Ordering::SeqCst) {
            let _ = write_close(&mut reader.stream, CLOSE_GOING_AWAY);
            break;
        }
        let frame = match read_frame(&mut reader, shutdown) {
            FrameRead::Frame(frame) => frame,
            FrameRead::Shutdown => {
                let _ = write_close(&mut reader.stream, CLOSE_GOING_AWAY);
                break;
            }
            FrameRead::ProtocolError(code) => {
                let _ = write_close(&mut reader.stream, code);
                break;
            }
            FrameRead::Closed => break,
        };
        match frame.opcode {
            OP_CLOSE => {
                let _ = write_frame(&mut reader.stream, OP_CLOSE, &frame.payload);
                break;
            }
            OP_PING => {
                if write_frame(&mut reader.stream, OP_PONG, &frame.payload).is_err() {
                    break;
                }
            }
            OP_PONG => {}
            OP_TEXT | OP_BINARY => {
                if fragment_opcode.is_some() {
                    let _ = write_close(&mut reader.stream, CLOSE_PROTOCOL_ERROR);
                    break 'outer;
                }
                if frame.fin {
                    if frame.opcode == OP_TEXT && !is_valid_utf8(&frame.payload) {
                        let _ = write_close(&mut reader.stream, CLOSE_INVALID_PAYLOAD);
                        break 'outer;
                    }
                    if frame.opcode == OP_TEXT
                        && handle_text(&mut reader.stream, &frame.payload).is_err()
                    {
                        break 'outer;
                    }
                } else {
                    fragment_opcode = Some(frame.opcode);
                    fragment_data = frame.payload;
                    if fragment_data.len() > MAX_MESSAGE_BYTES {
                        let _ = write_close(&mut reader.stream, CLOSE_MESSAGE_TOO_BIG);
                        break 'outer;
                    }
                }
            }
            OP_CONTINUATION => {
                let Some(opcode) = fragment_opcode else {
                    let _ = write_close(&mut reader.stream, CLOSE_PROTOCOL_ERROR);
                    break 'outer;
                };
                if fragment_data.len() + frame.payload.len() > MAX_MESSAGE_BYTES {
                    let _ = write_close(&mut reader.stream, CLOSE_MESSAGE_TOO_BIG);
                    break 'outer;
                }
                fragment_data.extend_from_slice(&frame.payload);
                if frame.fin {
                    if opcode == OP_TEXT && !is_valid_utf8(&fragment_data) {
                        let _ = write_close(&mut reader.stream, CLOSE_INVALID_PAYLOAD);
                        break 'outer;
                    }
                    if opcode == OP_TEXT && handle_text(&mut reader.stream, &fragment_data).is_err()
                    {
                        break 'outer;
                    }
                    fragment_opcode = None;
                    fragment_data = Vec::new();
                }
            }
            _ => break 'outer,
        }
    }
}

fn is_valid_utf8(payload: &[u8]) -> bool {
    std::str::from_utf8(payload).is_ok()
}

/// Server-initiated Close with a status code (RFC 6455 §7.1.2).
fn write_close(stream: &mut TcpStream, code: u16) -> std::io::Result<()> {
    write_frame(stream, OP_CLOSE, &code.to_be_bytes())
}

fn handle_text(stream: &mut TcpStream, payload: &[u8]) -> std::io::Result<()> {
    let text = String::from_utf8_lossy(payload);
    let parsed: serde_json::Value = match serde_json::from_str(&text) {
        Ok(value) => value,
        Err(_) => return Ok(()),
    };
    if parsed.get("type").and_then(serde_json::Value::as_str) == Some("ping") {
        let mut pong = serde_json::Map::new();
        pong.insert("type".to_owned(), json!("pong"));
        pong.insert("receivedAt".to_owned(), json!(now_ms()));
        // Echo the client's correlation fields when present (wire schema).
        if let Some(id) = parsed.get("id") {
            pong.insert("id".to_owned(), id.clone());
        }
        if let Some(sent_at) = parsed.get("sentAt") {
            pong.insert("sentAt".to_owned(), sent_at.clone());
        }
        return write_text_frame(stream, &serde_json::Value::Object(pong).to_string());
    }
    Ok(())
}

struct Frame {
    fin: bool,
    opcode: u8,
    payload: Vec<u8>,
}

struct FrameReader {
    stream: TcpStream,
    buffer: Vec<u8>,
    pos: usize,
}

enum ReadOutcome {
    Ok,
    Closed,
    Shutdown,
}

impl FrameReader {
    /// Fill `out` fully, retrying read timeouts so the shutdown flag stays
    /// observable; returns `Closed` on EOF/error.
    fn read_exact(&mut self, out: &mut [u8], shutdown: &AtomicBool) -> ReadOutcome {
        let mut filled = 0usize;
        while filled < out.len() {
            if shutdown.load(Ordering::SeqCst) {
                return ReadOutcome::Shutdown;
            }
            if self.pos < self.buffer.len() {
                let take = (self.buffer.len() - self.pos).min(out.len() - filled);
                out[filled..filled + take].copy_from_slice(&self.buffer[self.pos..self.pos + take]);
                self.pos += take;
                filled += take;
                if self.pos >= self.buffer.len() {
                    self.buffer = Vec::new();
                    self.pos = 0;
                }
            } else {
                match self.stream.read(&mut out[filled..]) {
                    Ok(0) => return ReadOutcome::Closed,
                    Ok(count) => filled += count,
                    Err(error)
                        if error.kind() == std::io::ErrorKind::WouldBlock
                            || error.kind() == std::io::ErrorKind::TimedOut =>
                    {
                        continue;
                    }
                    Err(_) => return ReadOutcome::Closed,
                }
            }
        }
        ReadOutcome::Ok
    }
}

/// Outcome of reading one client frame.
enum FrameRead {
    Frame(Frame),
    /// Server shutdown; the caller answers Close (1001).
    Shutdown,
    /// RFC 6455 violation; the caller answers Close with this status.
    ProtocolError(u16),
    /// EOF or transport error; the connection ends without a Close.
    Closed,
}

fn read_frame(reader: &mut FrameReader, shutdown: &AtomicBool) -> FrameRead {
    let mut head = [0u8; 2];
    match reader.read_exact(&mut head, shutdown) {
        ReadOutcome::Ok => {}
        ReadOutcome::Shutdown => return FrameRead::Shutdown,
        ReadOutcome::Closed => return FrameRead::Closed,
    }
    let fin = head[0] & 0x80 != 0;
    let opcode = head[0] & 0x0f;
    // RFC 6455 §5.2: no extension is negotiated, so every RSV bit must be 0,
    // and unknown/reserved opcodes are protocol errors — not silently dropped.
    if head[0] & RSV_MASK != 0
        || !matches!(
            opcode,
            OP_CONTINUATION | OP_TEXT | OP_BINARY | OP_CLOSE | OP_PING | OP_PONG
        )
    {
        return FrameRead::ProtocolError(CLOSE_PROTOCOL_ERROR);
    }
    let masked = head[1] & 0x80 != 0;
    let mut len = u64::from(head[1] & 0x7f);
    if len == 126 {
        let mut ext = [0u8; 2];
        match reader.read_exact(&mut ext, shutdown) {
            ReadOutcome::Ok => {}
            ReadOutcome::Shutdown => return FrameRead::Shutdown,
            ReadOutcome::Closed => return FrameRead::Closed,
        }
        len = u64::from(u16::from_be_bytes(ext));
    } else if len == 127 {
        let mut ext = [0u8; 8];
        match reader.read_exact(&mut ext, shutdown) {
            ReadOutcome::Ok => {}
            ReadOutcome::Shutdown => return FrameRead::Shutdown,
            ReadOutcome::Closed => return FrameRead::Closed,
        }
        len = u64::from_be_bytes(ext);
    }
    // RFC 6455 §5.5: control frames are single, unfragmented, <= 125 bytes.
    if opcode >= 0x8 && (!fin || len > 125) {
        return FrameRead::ProtocolError(CLOSE_PROTOCOL_ERROR);
    }
    // RFC 6455 §5.1: the server MUST close on an unmasked client frame.
    if !masked {
        return FrameRead::ProtocolError(CLOSE_PROTOCOL_ERROR);
    }
    if len > MAX_MESSAGE_BYTES as u64 {
        return FrameRead::ProtocolError(CLOSE_MESSAGE_TOO_BIG);
    }
    let mut mask_key = [0u8; 4];
    match reader.read_exact(&mut mask_key, shutdown) {
        ReadOutcome::Ok => {}
        ReadOutcome::Shutdown => return FrameRead::Shutdown,
        ReadOutcome::Closed => return FrameRead::Closed,
    }
    let mut payload = vec![0u8; len as usize];
    if len > 0 {
        match reader.read_exact(&mut payload, shutdown) {
            ReadOutcome::Ok => {}
            ReadOutcome::Shutdown => return FrameRead::Shutdown,
            ReadOutcome::Closed => return FrameRead::Closed,
        }
    }
    for (index, byte) in payload.iter_mut().enumerate() {
        *byte ^= mask_key[index % 4];
    }
    FrameRead::Frame(Frame {
        fin,
        opcode,
        payload,
    })
}

fn write_text_frame(stream: &mut TcpStream, text: &str) -> std::io::Result<()> {
    write_frame(stream, OP_TEXT, text.as_bytes())
}

/// Write one unmasked server frame (FIN set).
fn write_frame(stream: &mut TcpStream, opcode: u8, payload: &[u8]) -> std::io::Result<()> {
    let mut frame = Vec::with_capacity(payload.len() + 10);
    frame.push(0x80 | opcode);
    if payload.len() < 126 {
        #[allow(clippy::cast_possible_truncation)]
        frame.push(payload.len() as u8);
    } else if payload.len() <= u16::MAX as usize {
        frame.push(126);
        #[allow(clippy::cast_possible_truncation)]
        frame.extend_from_slice(&(payload.len() as u16).to_be_bytes());
    } else {
        frame.push(127);
        #[allow(clippy::cast_possible_truncation)]
        frame.extend_from_slice(&(payload.len() as u64).to_be_bytes());
    }
    frame.extend_from_slice(payload);
    stream.write_all(&frame)?;
    stream.flush()
}

const BASE64_ALPHABET: &[u8; 64] =
    b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

fn base64_encode(data: &[u8]) -> String {
    let mut out = String::with_capacity(data.len().div_ceil(3) * 4);
    for chunk in data.chunks(3) {
        let b0 = u32::from(chunk[0]);
        let b1 = u32::from(*chunk.get(1).unwrap_or(&0));
        let b2 = u32::from(*chunk.get(2).unwrap_or(&0));
        let combined = (b0 << 16) | (b1 << 8) | b2;
        let indices = [
            (combined >> 18) & 0x3f,
            (combined >> 12) & 0x3f,
            (combined >> 6) & 0x3f,
            combined & 0x3f,
        ];
        for (slot, index) in indices.iter().enumerate() {
            if (slot == 2 && chunk.len() < 2) || (slot == 3 && chunk.len() < 3) {
                out.push('=');
            } else {
                #[allow(clippy::cast_possible_truncation)]
                let alphabet_index = *index as usize;
                out.push(BASE64_ALPHABET[alphabet_index] as char);
            }
        }
    }
    out
}

/// Pure-Rust SHA-1 (FIPS 180-1), sufficient for the RFC 6455 accept value.
fn sha1(input: &[u8]) -> [u8; 20] {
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
        for i in 0..16 {
            w[i] = u32::from_be_bytes([
                chunk[i * 4],
                chunk[i * 4 + 1],
                chunk[i * 4 + 2],
                chunk[i * 4 + 3],
            ]);
        }
        for i in 16..80 {
            w[i] = (w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16]).rotate_left(1);
        }
        let (mut a, mut b, mut c, mut d, mut e) = (h[0], h[1], h[2], h[3], h[4]);
        for (i, &wi) in w.iter().enumerate() {
            let (f, k): (u32, u32) = if i < 20 {
                ((b & c) | ((!b) & d), 0x5A82_7999)
            } else if i < 40 {
                (b ^ c ^ d, 0x6ED9_EBA1)
            } else if i < 60 {
                ((b & c) | (b & d) | (c & d), 0x8F1B_BCDC)
            } else {
                (b ^ c ^ d, 0xCA62_C1D6)
            };
            let tmp = a
                .rotate_left(5)
                .wrapping_add(f)
                .wrapping_add(e)
                .wrapping_add(k)
                .wrapping_add(wi);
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
#[allow(clippy::expect_used)]
mod tests {
    use super::*;

    struct TestPair {
        client: TcpStream,
        handle: Option<std::thread::JoinHandle<()>>,
        active: Arc<AtomicU64>,
        shutdown: Arc<AtomicBool>,
        read_buf: Vec<u8>,
        read_pos: usize,
    }

    fn masked_frame(fin: bool, opcode: u8, payload: &[u8], mask: bool) -> Vec<u8> {
        masked_frame_bytes((if fin { 0x80 } else { 0x00 }) | opcode, payload, mask)
    }

    /// One masked frame with an explicitly chosen first byte (RSV/opcode).
    fn masked_frame_bytes(first_byte: u8, payload: &[u8], mask: bool) -> Vec<u8> {
        let mask_key = [0x01u8, 0x02, 0x03, 0x04];
        let mut frame = vec![first_byte];
        let mask_bit: u8 = if mask { 0x80 } else { 0x00 };
        #[allow(clippy::cast_possible_truncation)]
        if payload.len() < 126 {
            frame.push(mask_bit | payload.len() as u8);
        } else if payload.len() <= u16::MAX as usize {
            #[allow(clippy::cast_possible_truncation)]
            let len16 = payload.len() as u16;
            frame.push(mask_bit | 126);
            frame.extend_from_slice(&len16.to_be_bytes());
        } else {
            frame.push(mask_bit | 127);
            #[allow(clippy::cast_possible_truncation)]
            frame.extend_from_slice(&(payload.len() as u64).to_be_bytes());
        }
        if mask {
            frame.extend_from_slice(&mask_key);
        }
        for (index, byte) in payload.iter().enumerate() {
            frame.push(if mask {
                byte ^ mask_key[index % 4]
            } else {
                *byte
            });
        }
        frame
    }

    fn spawn_pair() -> TestPair {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind loopback");
        let addr = listener.local_addr().expect("local addr");
        let client = TcpStream::connect(addr).expect("connect pair");
        let (server, _) = listener.accept().expect("accept pair");
        let _ = client.set_nonblocking(false);
        let _ = client.set_read_timeout(Some(std::time::Duration::from_secs(10)));
        let shutdown = Arc::new(AtomicBool::new(false));
        let shutdown_thread = Arc::clone(&shutdown);
        let active = Arc::new(AtomicU64::new(0));
        let active_thread = Arc::clone(&active);
        let _ = server.set_nodelay(true);
        let handle = std::thread::spawn(move || {
            let reservation =
                WsReservation::try_acquire(&active_thread, crate::http::MAX_WS_HANDLERS)
                    .expect("reserve ws slot");
            serve_connection(
                server,
                Vec::new(),
                "dGhlIHNhbXBsZSBub25jZQ==",
                reservation,
                &shutdown_thread,
            );
        });
        let mut pair = TestPair {
            client,
            handle: Some(handle),
            active,
            shutdown,
            read_buf: Vec::new(),
            read_pos: 0,
        };
        // Drain the 101 handshake head, then the ready frame.
        {
            let mut head: Vec<u8> = Vec::new();
            let mut byte = [0u8; 1];
            loop {
                pair.client.read_exact(&mut byte).expect("handshake read");
                head.push(byte[0]);
                if head.ends_with(b"\r\n\r\n") {
                    break;
                }
            }
            assert!(
                head.starts_with(b"HTTP/1.1 101"),
                "unexpected handshake: {}",
                String::from_utf8_lossy(&head)
            );
        }
        let _ = pair.read_server_frame();
        pair
    }

    impl TestPair {
        fn send(&mut self, bytes: &[u8]) {
            self.client.write_all(bytes).expect("client write");
            let _ = self.client.flush();
        }

        fn read_exact(&mut self, out: &mut [u8]) {
            let mut filled = 0usize;
            while filled < out.len() {
                if self.read_pos < self.read_buf.len() {
                    let take = (self.read_buf.len() - self.read_pos).min(out.len() - filled);
                    out[filled..filled + take]
                        .copy_from_slice(&self.read_buf[self.read_pos..self.read_pos + take]);
                    self.read_pos += take;
                    filled += take;
                } else {
                    self.read_buf.clear();
                    self.read_pos = 0;
                    let mut buf = [0u8; 8192];
                    let count = self.client.read(&mut buf).expect("client read");
                    assert!(count > 0, "server closed unexpectedly");
                    self.read_buf.extend_from_slice(&buf[..count]);
                }
            }
        }

        fn read_server_frame(&mut self) -> (u8, Vec<u8>) {
            let mut head = [0u8; 2];
            self.read_exact(&mut head);
            let opcode = head[0] & 0x0f;
            let mut len = u64::from(head[1] & 0x7f);
            if len == 126 {
                let mut ext = [0u8; 2];
                self.read_exact(&mut ext);
                len = u64::from(u16::from_be_bytes(ext));
            } else if len == 127 {
                let mut ext = [0u8; 8];
                self.read_exact(&mut ext);
                len = u64::from_be_bytes(ext);
            }
            let mut payload = vec![0u8; len as usize];
            if len > 0 {
                self.read_exact(&mut payload);
            }
            (opcode, payload)
        }

        fn expect_close(&mut self, code: u16) {
            let (opcode, payload) = self.read_server_frame();
            assert_eq!(opcode, OP_CLOSE);
            assert_eq!(payload.len(), 2);
            assert_eq!(u16::from_be_bytes([payload[0], payload[1]]), code);
        }

        fn join(&mut self) {
            if let Some(handle) = self.handle.take() {
                handle.join().expect("server thread panicked");
            }
            assert_eq!(self.active.load(Ordering::SeqCst), 0);
        }
    }

    #[test]
    fn accept_matches_rfc6455_example() {
        // RFC 6455 §1.3 worked example.
        assert_eq!(
            compute_accept("dGhlIHNhbXBsZSBub25jZQ=="),
            "s3pPLMBiTxaQ9kYGzzhZRbK+xOo="
        );
    }

    #[test]
    fn sha1_known_vectors() {
        let hex = |bytes: &[u8]| bytes.iter().map(|b| format!("{b:02x}")).collect::<String>();
        assert_eq!(hex(&sha1(b"")), "da39a3ee5e6b4b0d3255bfef95601890afd80709");
        assert_eq!(
            hex(&sha1(b"abc")),
            "a9993e364706816aba3e25717850c26c9cd0d89d"
        );
        assert_eq!(
            hex(&sha1(b"The quick brown fox jumps over the lazy dog")),
            "2fd4e1c67a2d28fced849ee1bb76e7391b93eb12"
        );
    }

    #[test]
    fn fragmented_message_under_cap_is_reassembled() {
        let mut pair = spawn_pair();
        pair.send(&masked_frame(false, OP_TEXT, br#"{"type":"pi"#, true));
        pair.send(&masked_frame(true, OP_CONTINUATION, br#"ng"}"#, true));
        let (opcode, payload) = pair.read_server_frame();
        assert_eq!(opcode, OP_TEXT);
        let pong: serde_json::Value = serde_json::from_slice(&payload).expect("pong JSON");
        assert_eq!(pong["type"], json!("pong"));
        assert!(pong["receivedAt"].is_u64(), "{pong}");
        pair.send(&masked_frame(true, OP_CLOSE, b"", true));
        let _ = pair.read_server_frame();
        pair.join();
    }

    #[test]
    fn text_ping_pong_carries_received_at_and_echoes_correlation_fields() {
        let mut pair = spawn_pair();
        pair.send(&masked_frame(
            true,
            OP_TEXT,
            br#"{"type":"ping","id":"app-1","sentAt":7}"#,
            true,
        ));
        let (opcode, payload) = pair.read_server_frame();
        assert_eq!(opcode, OP_TEXT);
        let pong: serde_json::Value = serde_json::from_slice(&payload).expect("pong JSON");
        assert_eq!(pong["type"], json!("pong"));
        assert_eq!(pong["id"], json!("app-1"));
        assert_eq!(pong["sentAt"], json!(7));
        assert!(
            pong["receivedAt"].as_u64().is_some_and(|ms| ms > 0),
            "{pong}"
        );
        // A bare ping gets only the contract fields.
        pair.send(&masked_frame(true, OP_TEXT, br#"{"type":"ping"}"#, true));
        let (opcode, payload) = pair.read_server_frame();
        assert_eq!(opcode, OP_TEXT);
        let pong: serde_json::Value = serde_json::from_slice(&payload).expect("pong JSON");
        assert_eq!(pong["type"], json!("pong"));
        assert!(pong["receivedAt"].is_u64(), "{pong}");
        assert!(pong.get("id").is_none(), "{pong}");
        assert!(pong.get("sentAt").is_none(), "{pong}");
        pair.send(&masked_frame(true, OP_CLOSE, b"", true));
        let _ = pair.read_server_frame();
        pair.join();
    }

    #[test]
    fn fragmented_message_over_cap_closes_1009() {
        let mut pair = spawn_pair();
        let chunk = vec![b'a'; MAX_MESSAGE_BYTES / 2 + 1];
        pair.send(&masked_frame(false, OP_BINARY, &chunk, true));
        pair.send(&masked_frame(true, OP_CONTINUATION, &chunk, true));
        pair.expect_close(CLOSE_MESSAGE_TOO_BIG);
        pair.join();
    }

    #[test]
    fn unmasked_client_frame_closes_1002() {
        let mut pair = spawn_pair();
        pair.send(&masked_frame(true, OP_TEXT, br#"{"type":"ping"}"#, false));
        pair.expect_close(CLOSE_PROTOCOL_ERROR);
        pair.join();
    }

    #[test]
    fn fragmented_control_frame_closes_1002() {
        let mut pair = spawn_pair();
        pair.send(&masked_frame(false, OP_PING, b"hi", true));
        pair.expect_close(CLOSE_PROTOCOL_ERROR);
        pair.join();
    }

    #[test]
    fn oversized_control_frame_closes_1002() {
        let mut pair = spawn_pair();
        pair.send(&masked_frame(true, OP_PING, &[b'x'; 126], true));
        pair.expect_close(CLOSE_PROTOCOL_ERROR);
        pair.join();
    }

    #[test]
    fn new_data_frame_during_fragment_closes_1002() {
        let mut pair = spawn_pair();
        pair.send(&masked_frame(false, OP_TEXT, br#"{"type":"pi"#, true));
        pair.send(&masked_frame(true, OP_TEXT, br#"ng"}"#, true));
        pair.expect_close(CLOSE_PROTOCOL_ERROR);
        pair.join();
    }

    #[test]
    fn continuation_without_fragment_closes_1002() {
        let mut pair = spawn_pair();
        pair.send(&masked_frame(true, OP_CONTINUATION, b"orphan", true));
        pair.expect_close(CLOSE_PROTOCOL_ERROR);
        pair.join();
    }

    #[test]
    fn invalid_utf8_text_closes_1007() {
        let mut pair = spawn_pair();
        pair.send(&masked_frame(true, OP_TEXT, &[0xff, 0xfe], true));
        pair.expect_close(CLOSE_INVALID_PAYLOAD);
        pair.join();
    }

    #[test]
    fn rsv_bits_close_1002() {
        for rsv in [0x40u8, 0x20, 0x10] {
            let mut pair = spawn_pair();
            pair.send(&masked_frame_bytes(
                0x80 | rsv | OP_TEXT,
                br#"{"type":"ping"}"#,
                true,
            ));
            pair.expect_close(CLOSE_PROTOCOL_ERROR);
            pair.join();
        }
    }

    #[test]
    fn unknown_opcodes_close_1002() {
        for opcode in [0x03u8, 0x07, 0x0B, 0x0F] {
            let mut pair = spawn_pair();
            pair.send(&masked_frame_bytes(0x80 | opcode, b"", true));
            pair.expect_close(CLOSE_PROTOCOL_ERROR);
            pair.join();
        }
    }

    #[test]
    fn reservation_guard_is_exclusive_and_released_on_drop() {
        let active = Arc::new(AtomicU64::new(0));
        let reservation = WsReservation::try_acquire(&active, 1).expect("first reservation");
        assert_eq!(active.load(Ordering::SeqCst), 1);
        assert!(
            WsReservation::try_acquire(&active, 1).is_none(),
            "capacity must be exclusive"
        );
        drop(reservation);
        assert_eq!(active.load(Ordering::SeqCst), 0);
    }

    #[cfg(unix)]
    #[test]
    fn handshake_write_failure_releases_the_reservation() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind loopback");
        let addr = listener.local_addr().expect("local addr");
        let client = TcpStream::connect(addr).expect("connect pair");
        let (server, _) = listener.accept().expect("accept pair");
        // A shut-down write side makes the 101 handshake write fail.
        server
            .shutdown(std::net::Shutdown::Write)
            .expect("shutdown write");
        let active = Arc::new(AtomicU64::new(0));
        let reservation = WsReservation::try_acquire(&active, crate::http::MAX_WS_HANDLERS)
            .expect("reserve slot");
        assert_eq!(active.load(Ordering::SeqCst), 1);
        let shutdown = AtomicBool::new(false);
        serve_connection(
            server,
            Vec::new(),
            "dGhlIHNhbXBsZSBub25jZQ==",
            reservation,
            &shutdown,
        );
        assert_eq!(active.load(Ordering::SeqCst), 0);
        drop(client);
    }

    #[test]
    fn shutdown_sends_close_1001_and_exits() {
        let mut pair = spawn_pair();
        pair.shutdown.store(true, Ordering::SeqCst);
        pair.expect_close(CLOSE_GOING_AWAY);
        pair.join();
    }
}
