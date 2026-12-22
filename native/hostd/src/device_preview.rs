//! Bounded duplex WebSocket transport for an authenticated local simulator.
//!
//! The helper accepts one metadata frame on stdin, opens exactly one loopback
//! WebSocket, then relays complete text/binary messages using length-prefixed
//! stdio frames. Credentials are read from stdin and never placed in argv.

use crate::socket::PrivateClone as _;
use std::io::{self, BufReader, Read, Write};
use std::net::{IpAddr, Shutdown, SocketAddr, TcpStream};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use base64::Engine;
use serde::Deserialize;
use url::Url;

const MAX_REQUEST_BYTES: usize = 8 * 1024;
const MAX_MESSAGE_BYTES: usize = 2 * 1024 * 1024;
const MAX_HANDSHAKE_BYTES: usize = 16 * 1024;
const MAX_TIMEOUT_MS: u64 = 30_000;
const STDIO_OPEN: u8 = 2;
const STDIO_CLOSE: u8 = 3;
const STDIO_ERROR: u8 = 4;
const WS_GUID: &str = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Request {
    url: String,
    token: String,
    timeout_ms: u64,
}

#[derive(Clone, Copy)]
struct Target {
    address: SocketAddr,
    timeout: Duration,
}

enum ClientFrame {
    Message { kind: u8, bytes: Vec<u8> },
    Close(Vec<u8>),
    End,
    Failure(&'static str),
}

/// Serve one authenticated local device-preview WebSocket until either side
/// closes. Stdio frames are `u32 BE length` followed by `kind + payload`.
pub fn serve() -> Result<(), String> {
    let request_bytes = match read_stdio_frame(MAX_REQUEST_BYTES) {
        Ok(bytes) => bytes,
        Err(_) => return Ok(()),
    };
    let request: Request = match serde_json::from_slice(&request_bytes) {
        Ok(request) => request,
        Err(_) => {
            write_stdio_frame(STDIO_ERROR, b"invalid-request")
                .map_err(|_| "preview output unavailable")?;
            return Ok(());
        }
    };
    let target = match validate_request(&request) {
        Ok(target) => target,
        Err(code) => {
            write_stdio_frame(STDIO_ERROR, code.as_bytes())
                .map_err(|_| "preview output unavailable")?;
            return Ok(());
        }
    };
    match relay(request, target) {
        Ok(()) => Ok(()),
        Err(code) => {
            let _ = write_stdio_frame(STDIO_ERROR, code.as_bytes());
            Ok(())
        }
    }
}

fn validate_request(request: &Request) -> Result<Target, &'static str> {
    if request.url.len() > 4096
        || request.token.is_empty()
        || request.token.len() > 256
        || !request
            .token
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
        || request.timeout_ms == 0
        || request.timeout_ms > MAX_TIMEOUT_MS
    {
        return Err("invalid-request");
    }
    let url = Url::parse(&request.url).map_err(|_| "invalid-request")?;
    if url.scheme() != "ws"
        || !url.username().is_empty()
        || url.password().is_some()
        || url.fragment().is_some()
        || !url.host().is_some_and(is_loopback_host)
    {
        return Err("invalid-request");
    }
    let path = url.path();
    let ios = path == "/vendor/serve-sim/helper/ws";
    let android = path == "/vendor/serve-emu/ws";
    if !ios && !android {
        return Err("invalid-request");
    }
    let device = url
        .query_pairs()
        .find_map(|(key, value)| (key == "device").then(|| value.into_owned()))
        .ok_or("invalid-request")?;
    if device.is_empty()
        || device.len() > 128
        || !device
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-'))
    {
        return Err("invalid-request");
    }
    let expected_query = if ios {
        format!("device={device}")
    } else {
        format!("device={device}&frame-meta=1")
    };
    let alternate_android_query = format!("frame-meta=1&device={device}");
    if url.query() != Some(expected_query.as_str())
        && !(android && url.query() == Some(alternate_android_query.as_str()))
    {
        return Err("invalid-request");
    }
    let address = match url.host().ok_or("invalid-request")? {
        url::Host::Ipv4(ip) if ip.is_loopback() => IpAddr::V4(ip),
        url::Host::Ipv6(ip) if ip.is_loopback() => IpAddr::V6(ip),
        _ => return Err("invalid-request"),
    };
    let port = url
        .port_or_known_default()
        .filter(|port| *port != 0)
        .ok_or("invalid-request")?;
    Ok(Target {
        address: SocketAddr::new(address, port),
        timeout: Duration::from_millis(request.timeout_ms),
    })
}

fn is_loopback_host(host: url::Host<&str>) -> bool {
    match host {
        url::Host::Ipv4(ip) => ip.is_loopback(),
        url::Host::Ipv6(ip) => ip.is_loopback(),
        url::Host::Domain(_) => false,
    }
}

fn relay(request: Request, target: Target) -> Result<(), &'static str> {
    let deadline = Instant::now()
        .checked_add(target.timeout)
        .ok_or("invalid-request")?;
    let mut read_stream = TcpStream::connect_timeout(&target.address, target.timeout)
        .map_err(|error| classify_connect_error(&error))?;
    read_stream
        .set_write_timeout(Some(target.timeout))
        .map_err(|_| "connect-failed")?;

    let url = Url::parse(&request.url).map_err(|_| "invalid-request")?;
    let mut nonce = [0u8; 16];
    getrandom::fill(&mut nonce).map_err(|_| "handshake-failed")?;
    let key = base64::engine::general_purpose::STANDARD.encode(nonce);
    let expected_accept = base64::engine::general_purpose::STANDARD.encode(
        aws_lc_rs::digest::digest(
            &aws_lc_rs::digest::SHA1_FOR_LEGACY_USE_ONLY,
            format!("{key}{WS_GUID}").as_bytes(),
        )
        .as_ref(),
    );
    let host = match url.host().ok_or("invalid-request")? {
        url::Host::Ipv6(ip) => format!("[{ip}]:{}", target.address.port()),
        _ => format!(
            "{}:{}",
            url.host_str().ok_or("invalid-request")?,
            target.address.port()
        ),
    };
    let target_path = url.query().map_or_else(
        || url.path().to_owned(),
        |query| format!("{}?{query}", url.path()),
    );
    write!(
        read_stream,
        "GET {target_path} HTTP/1.1\r\nHost: {host}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\nAuthorization: Bearer {}\r\n\r\n",
        request.token
    )
    .map_err(|_| "handshake-failed")?;
    let mut reader = BufReader::with_capacity(2048, read_stream);
    let headers =
        crate::device_hub::read_handshake_headers(&mut reader, deadline, MAX_HANDSHAKE_BYTES)?;
    crate::device_hub::validate_websocket_handshake(&headers, &expected_accept)?;

    let write_stream = reader
        .get_ref()
        .try_clone_private()
        .map_err(|_| "connect-failed")?;
    let write_stream = Arc::new(Mutex::new(write_stream));
    let close_sent = Arc::new(AtomicBool::new(false));
    write_stdio_frame(STDIO_OPEN, &[]).map_err(|_| "invalid-frame")?;

    let input_error = Arc::new(Mutex::new(None));
    let input_error_worker = Arc::clone(&input_error);
    let close_sent_worker = Arc::clone(&close_sent);
    let write_stream_worker = Arc::clone(&write_stream);
    thread::Builder::new()
        .name("device-preview-stdio".into())
        .spawn(move || {
            loop {
                let frame = match read_client_frame() {
                    Ok(frame) => frame,
                    Err(code) => ClientFrame::Failure(code),
                };
                let is_end = matches!(&frame, ClientFrame::End | ClientFrame::Close(_));
                let failed = matches!(&frame, ClientFrame::Failure(_));
                let result = match &frame {
                    ClientFrame::Message { kind, bytes } => {
                        let opcode = if *kind == 0 { 0x1 } else { 0x2 };
                        write_ws_frame(&write_stream_worker, opcode, bytes)
                    }
                    ClientFrame::Close(payload) => {
                        close_sent_worker.store(true, Ordering::Release);
                        write_ws_frame(&write_stream_worker, 0x8, payload)
                    }
                    ClientFrame::End => {
                        close_sent_worker.store(true, Ordering::Release);
                        write_ws_frame(&write_stream_worker, 0x8, &[])
                    }
                    ClientFrame::Failure(code) => {
                        if let Ok(mut error) = input_error_worker.lock() {
                            *error = Some(*code);
                        }
                        close_sent_worker.store(true, Ordering::Release);
                        write_ws_frame(&write_stream_worker, 0x8, &[])
                    }
                };
                if result.is_err() || is_end || failed {
                    if is_end {
                        thread::sleep(Duration::from_millis(500));
                    }
                    if let Ok(stream) = write_stream_worker.lock() {
                        let _ = stream.shutdown(Shutdown::Both);
                    }
                    break;
                }
            }
        })
        .map_err(|_| "connect-failed")?;

    let mut fragment_kind = None;
    let mut fragments = Vec::new();
    loop {
        let (fin, opcode, payload) = match crate::device_hub::read_server_frame(
            &mut reader,
            long_read_deadline(),
            MAX_MESSAGE_BYTES,
        ) {
            Ok(frame) => frame,
            Err(code) => {
                let code = input_error
                    .lock()
                    .ok()
                    .and_then(|value| *value)
                    .unwrap_or(code);
                write_stdio_frame(STDIO_ERROR, code.as_bytes()).map_err(|_| "invalid-frame")?;
                return Ok(());
            }
        };
        match opcode {
            0x8 => {
                validate_close_payload(&payload)?;
                if !close_sent.load(Ordering::Acquire) {
                    close_sent.store(true, Ordering::Release);
                    write_ws_frame(&write_stream, 0x8, &payload)?;
                }
                write_stdio_frame(STDIO_CLOSE, &payload).map_err(|_| "invalid-frame")?;
                return Ok(());
            }
            0x9 => write_ws_frame(&write_stream, 0xA, &payload)?,
            0xA => {}
            0x1 | 0x2 => {
                if fragment_kind.is_some() || payload.len() > MAX_MESSAGE_BYTES {
                    return Err("invalid-frame");
                }
                if fin {
                    // Video packets usually fit a single frame. Write them
                    // directly rather than copying every frame into fragments.
                    relay_message(opcode, &payload)?;
                } else {
                    fragment_kind = Some(opcode);
                    fragments.extend_from_slice(&payload);
                }
            }
            0x0 => {
                let kind = fragment_kind.ok_or("invalid-frame")?;
                if fragments.len().saturating_add(payload.len()) > MAX_MESSAGE_BYTES {
                    return Err("invalid-frame");
                }
                fragments.extend_from_slice(&payload);
                if fin {
                    relay_message(kind, &fragments)?;
                    fragment_kind = None;
                    fragments.clear();
                }
            }
            _ => return Err("invalid-frame"),
        }
    }
}

fn long_read_deadline() -> Instant {
    Instant::now()
        .checked_add(Duration::from_secs(24 * 60 * 60))
        .unwrap_or_else(Instant::now)
}

fn relay_message(kind: u8, bytes: &[u8]) -> Result<(), &'static str> {
    if bytes.len() > MAX_MESSAGE_BYTES {
        return Err("invalid-frame");
    }
    let kind = match kind {
        0x1 => {
            std::str::from_utf8(bytes).map_err(|_| "invalid-frame")?;
            0
        }
        0x2 => 1,
        _ => return Err("invalid-frame"),
    };
    write_stdio_frame(kind, bytes).map_err(|_| "invalid-frame")
}

fn write_ws_frame(
    stream: &Arc<Mutex<TcpStream>>,
    opcode: u8,
    payload: &[u8],
) -> Result<(), &'static str> {
    let mut stream = stream.lock().map_err(|_| "send-failed")?;
    crate::device_hub::write_client_frame(
        &mut stream,
        opcode,
        payload,
        Instant::now() + Duration::from_secs(5),
    )
}

fn classify_connect_error(error: &io::Error) -> &'static str {
    if matches!(
        error.kind(),
        io::ErrorKind::TimedOut | io::ErrorKind::WouldBlock
    ) {
        "timeout"
    } else {
        "connect-failed"
    }
}

fn read_client_frame() -> Result<ClientFrame, &'static str> {
    let mut length = [0u8; 4];
    let mut stdin = io::stdin();
    match stdin.read(&mut length[..1]) {
        Ok(0) => return Ok(ClientFrame::End),
        Ok(1) => {}
        Ok(_) => return Err("invalid-frame"),
        Err(_) => return Err("invalid-frame"),
    }
    stdin
        .read_exact(&mut length[1..])
        .map_err(|_| "invalid-frame")?;
    let length = u32::from_be_bytes(length) as usize;
    if !(1..=MAX_MESSAGE_BYTES + 1).contains(&length) {
        return Err("invalid-frame");
    }
    let mut tag = [0u8; 1];
    stdin.read_exact(&mut tag).map_err(|_| "invalid-frame")?;
    let kind = tag[0];
    if !matches!(kind, 0 | 1 | STDIO_CLOSE) || (kind == STDIO_CLOSE && length > 126) {
        return Err("invalid-frame");
    }
    let mut payload = vec![0u8; length - 1];
    stdin
        .read_exact(&mut payload)
        .map_err(|_| "invalid-frame")?;
    match kind {
        0 => {
            std::str::from_utf8(&payload).map_err(|_| "invalid-frame")?;
            Ok(ClientFrame::Message {
                kind,
                bytes: payload,
            })
        }
        1 => Ok(ClientFrame::Message {
            kind,
            bytes: payload,
        }),
        STDIO_CLOSE => {
            validate_close_payload(&payload)?;
            Ok(ClientFrame::Close(payload))
        }
        _ => Err("invalid-frame"),
    }
}

fn read_stdio_frame(max_bytes: usize) -> io::Result<Vec<u8>> {
    let mut length = [0u8; 4];
    let mut stdin = io::stdin();
    stdin.read_exact(&mut length)?;
    let length = u32::from_be_bytes(length) as usize;
    if length == 0 || length > max_bytes {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "invalid frame"));
    }
    let mut bytes = vec![0; length];
    stdin.read_exact(&mut bytes)?;
    Ok(bytes)
}

fn write_stdio_frame(kind: u8, payload: &[u8]) -> io::Result<()> {
    if payload.len() > MAX_MESSAGE_BYTES {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "frame too large",
        ));
    }
    let length = u32::try_from(payload.len() + 1)
        .map_err(|_| io::Error::new(io::ErrorKind::InvalidData, "frame too large"))?;
    let mut stdout = io::stdout().lock();
    stdout.write_all(&length.to_be_bytes())?;
    stdout.write_all(&[kind])?;
    stdout.write_all(payload)?;
    stdout.flush()
}

fn validate_close_payload(payload: &[u8]) -> Result<(), &'static str> {
    if payload.len() == 1 || payload.len() > 125 {
        return Err("invalid-frame");
    }
    if payload.len() >= 2 {
        let code = u16::from_be_bytes([payload[0], payload[1]]);
        if !(1000..=4999).contains(&code)
            || matches!(code, 1004 | 1005 | 1006 | 1015)
            || (1016..=2999).contains(&code)
        {
            return Err("invalid-frame");
        }
        std::str::from_utf8(&payload[2..]).map_err(|_| "invalid-frame")?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn preview_target_is_confined_to_the_loopback_hub() {
        let allowed = |url: &str| {
            validate_request(&Request {
                url: url.to_owned(),
                token: "local-fixture".into(),
                timeout_ms: 1000,
            })
            .is_ok()
        };
        assert!(allowed(
            "ws://127.0.0.1:3001/vendor/serve-emu/ws?device=emulator-5554&frame-meta=1"
        ));
        assert!(allowed(
            "ws://[::1]:3001/vendor/serve-sim/helper/ws?device=abc"
        ));
        for url in [
            "ws://localhost:3001/vendor/serve-sim/helper/ws?device=abc",
            "ws://192.0.2.1:3001/vendor/serve-sim/helper/ws?device=abc",
            "ws://user@127.0.0.1:3001/vendor/serve-sim/helper/ws?device=abc",
            "ws://127.0.0.1:3001/vendor/serve-emu/ws?device=abc",
            "ws://127.0.0.1:3001/vendor/serve-sim/helper/ws?device=abc&device=def",
            "ws://127.0.0.1:3001/vendor/serve-sim/helper/ws?device=abc%0D%0A",
            "ws://127.0.0.1:3001/elsewhere?device=abc",
        ] {
            assert!(!allowed(url));
        }
    }

    #[test]
    fn close_frames_enforce_code_length_and_utf8() {
        assert!(validate_close_payload(&[]).is_ok());
        assert!(validate_close_payload(&1000u16.to_be_bytes()).is_ok());
        for payload in [&[1][..], &1006u16.to_be_bytes(), &[3, 232, 255], &[0; 126]] {
            assert!(validate_close_payload(payload).is_err());
        }
    }
}
