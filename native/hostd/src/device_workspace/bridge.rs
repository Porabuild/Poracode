use crate::socket::PrivateClone as _;
use std::io::{BufReader, ErrorKind, Read, Write};
use std::net::{IpAddr, Shutdown, SocketAddr, TcpStream};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use serde_json::{Value, json};
use url::Url;
use uuid::Uuid;

use super::PreviewTicketBinding;
use super::preview_input::PreviewInput;
use super::preview_metadata;
use crate::http::Connection;

const MAX_PACKET: usize = 2 * 1024 * 1024;
const MAX_CREDIT_BYTES: usize = 4 * 1024 * 1024;
const MAX_CREDIT_PACKETS: usize = 64;
const MAX_INPUT: usize = 64 * 1024;
pub(super) const IO_TIMEOUT: Duration = Duration::from_secs(5);

#[derive(Default)]
pub(super) struct Credits {
    bytes: usize,
    packets: usize,
    pub(super) closed: bool,
    cleaning: bool,
    pending: usize,
    failed: bool,
    pub(super) worker_done: bool,
}

impl Credits {
    fn acknowledge(&mut self, value: &Value) -> bool {
        if value.as_object().is_none_or(|v| v.len() != 1)
            || value["ok"] != true
            || self.pending == 0
        {
            self.failed = true;
            return false;
        }
        self.pending -= 1;
        true
    }

    pub(super) fn grant(&mut self, value: &Value) -> Option<()> {
        let fields = value.as_object()?;
        if fields.len() != 4 || value["type"] != "device-preview-credit" || value["version"] != 1 {
            return None;
        }
        let bytes = usize::try_from(value["bytes"].as_u64()?).ok()?;
        let packets = usize::try_from(value["packets"].as_u64()?).ok()?;
        if bytes == 0 || packets == 0 || self.closed {
            return None;
        }
        let bytes = self
            .bytes
            .checked_add(bytes)
            .filter(|n| *n <= MAX_CREDIT_BYTES)?;
        let packets = self
            .packets
            .checked_add(packets)
            .filter(|n| *n <= MAX_CREDIT_PACKETS)?;
        self.bytes = bytes;
        self.packets = packets;
        Some(())
    }

    pub(super) fn take(&mut self, bytes: usize) -> bool {
        if bytes == 0 || bytes > MAX_PACKET || self.bytes < bytes || self.packets == 0 {
            return false;
        }
        self.bytes -= bytes;
        self.packets -= 1;
        true
    }
}

fn target(raw: &str, serial: &str, token: &str) -> Option<(Url, SocketAddr)> {
    if raw.len() > 4096
        || serial.len() > 128
        || !serial
            .strip_prefix("emulator-")
            .is_some_and(|s| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit()))
        || token.is_empty()
        || token.len() > 256
        || !token
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
    {
        return None;
    }
    let url = Url::parse(raw).ok()?;
    if url.scheme() != "ws"
        || !url.username().is_empty()
        || url.password().is_some()
        || url.fragment().is_some()
        || url.path() != "/vendor/serve-emu/ws"
        || url.query() != Some(format!("device={serial}&frame-meta=1").as_str())
    {
        return None;
    }
    let ip = match url.host()? {
        url::Host::Ipv4(ip) if ip.is_loopback() => IpAddr::V4(ip),
        url::Host::Ipv6(ip) if ip.is_loopback() => IpAddr::V6(ip),
        _ => return None,
    };
    let port = url.port_or_known_default().filter(|port| *port != 0)?;
    Some((url, SocketAddr::new(ip, port)))
}

pub(super) fn client_frame(opcode: u8, data: &[u8]) -> Vec<u8> {
    let mut frame = Vec::with_capacity(data.len() + 10);
    frame.push(0x80 | opcode);
    match data.len() {
        0..=125 => frame.push(data.len() as u8),
        126..=65535 => {
            frame.push(126);
            frame.extend_from_slice(&(data.len() as u16).to_be_bytes());
        }
        _ => {
            frame.push(127);
            frame.extend_from_slice(&(data.len() as u64).to_be_bytes());
        }
    }
    frame.extend_from_slice(data);
    frame
}

pub(super) fn write_client(stream: &mut Connection, data: &[u8]) -> std::io::Result<()> {
    let deadline = Instant::now() + IO_TIMEOUT;
    let mut data = data;
    while !data.is_empty() {
        if Instant::now() >= deadline {
            return Err(ErrorKind::TimedOut.into());
        }
        match stream.write(data) {
            Ok(0) => return Err(ErrorKind::WriteZero.into()),
            Ok(n) => data = &data[n..],
            Err(error) if error.kind() == ErrorKind::Interrupted => {}
            Err(error) if error.kind() == ErrorKind::WouldBlock => {
                crate::http::wait_socket(stream.socket(), true, Some(deadline))?;
            }
            Err(error) => return Err(error),
        }
    }
    loop {
        if Instant::now() >= deadline {
            return Err(ErrorKind::TimedOut.into());
        }
        match stream.flush() {
            Ok(()) => return Ok(()),
            Err(error) if error.kind() == ErrorKind::Interrupted => {}
            Err(error) if error.kind() == ErrorKind::WouldBlock => {
                crate::http::wait_socket(stream.socket(), true, Some(deadline))?;
            }
            Err(error) => return Err(error),
        }
    }
}

// Decode one masked client frame without blocking on a partial frame.
pub(super) fn next_frame(buffer: &mut Vec<u8>) -> Result<Option<(bool, u8, Vec<u8>)>, ()> {
    if buffer.len() < 2 {
        return Ok(None);
    }
    let fin = buffer[0] & 0x80 != 0;
    let opcode = buffer[0] & 0x0f;
    if buffer[0] & 0x70 != 0 || buffer[1] & 0x80 == 0 {
        return Err(());
    }
    let (length, offset) = match buffer[1] & 0x7f {
        126 if buffer.len() < 4 => return Ok(None),
        126 => (usize::from(u16::from_be_bytes([buffer[2], buffer[3]])), 4),
        127 if buffer.len() < 10 => return Ok(None),
        127 => {
            let length = u64::from_be_bytes(buffer[2..10].try_into().map_err(|_| ())?);
            (usize::try_from(length).map_err(|_| ())?, 10)
        }
        n => (usize::from(n), 2),
    };
    if length > MAX_INPUT || (opcode >= 8 && (!fin || length > 125)) {
        return Err(());
    }
    let end = offset + 4 + length;
    if buffer.len() < end {
        return Ok(None);
    }
    let mask: [u8; 4] = buffer[offset..offset + 4].try_into().map_err(|_| ())?;
    let data = buffer[offset + 4..end]
        .iter()
        .enumerate()
        .map(|(i, b)| b ^ mask[i & 3])
        .collect();
    buffer.drain(..end);
    Ok(Some((fin, opcode, data)))
}

/// Opens a websocket to the loopback hub.
pub(super) fn open_socket(
    address: SocketAddr,
    target: &str,
    token: &str,
) -> Option<(TcpStream, BufReader<TcpStream>)> {
    let stream = TcpStream::connect_timeout(&address, IO_TIMEOUT).ok()?;
    stream.set_write_timeout(Some(IO_TIMEOUT)).ok()?;
    let mut writer = stream.try_clone_private().ok()?;
    let mut nonce = [0; 16];
    getrandom::fill(&mut nonce).ok()?;
    let ws_key = STANDARD.encode(nonce);
    let accept = crate::ws::compute_accept(&ws_key);
    write!(
        writer,
        "GET {target} HTTP/1.1\r\nHost: {address}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: {ws_key}\r\nSec-WebSocket-Version: 13\r\nAuthorization: Bearer {token}\r\n\r\n",
    )
    .ok()?;
    let mut reader = BufReader::new(stream);
    let headers = crate::device_hub::read_handshake_headers(
        &mut reader,
        Instant::now() + IO_TIMEOUT,
        16 * 1024,
    )
    .ok()?;
    crate::device_hub::validate_websocket_handshake(&headers, &accept).ok()?;
    Some((writer, reader))
}

pub(super) fn handshake(key: &str) -> String {
    format!(
        "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: {}\r\n\r\n",
        crate::ws::compute_accept(key)
    )
}

/// Announces the surface that input must name from here on.
pub(super) fn geometry_message(epoch: Uuid) -> String {
    json!({"type":"device-preview-geometry","version":1,"epoch":epoch.to_string()}).to_string()
}

pub(super) fn unavailable(client: &mut Connection) {
    let _ = write_client(
        client,
        b"HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n",
    );
    let _ = client.shutdown(Shutdown::Both);
}

#[allow(clippy::too_many_arguments)]
pub(super) fn serve(
    binding: &PreviewTicketBinding,
    managed: &super::ManagedPreview,
    mut client: Connection,
    mut leftover: Vec<u8>,
    key: &str,
    shutdown: &AtomicBool,
    remaining: &(dyn Fn() -> Option<Duration> + Sync),
) {
    let setup = || -> Option<(TcpStream, BufReader<TcpStream>, Value)> {
        let raw = binding.upstream_ws_url.as_deref()?;
        let token = binding.upstream_token.as_deref()?;
        let serial = binding.device.as_deref()?;
        let (url, address) = target(raw, serial, token)?;
        let origin = format!("http://{address}");
        let metadata = preview_metadata::android(&origin, token, serial, false);
        if metadata.status != 200 {
            return None;
        }
        let metadata: Value = serde_json::from_slice(&metadata.body).ok()?;
        if metadata["stream"]["transport"] != "websocket"
            || !valid_size(&metadata["size"])
            || remaining().is_none_or(|d| d.is_zero())
            || shutdown.load(Ordering::Acquire)
        {
            return None;
        }
        let (writer, reader) =
            open_socket(address, &format!("{}?{}", url.path(), url.query()?), token)?;
        if !managed.verify_identity() {
            return None;
        }
        Some((writer, reader, metadata["size"].clone()))
    };
    let Some((upstream, reader, size)) = setup() else {
        unavailable(&mut client);
        return;
    };
    if remaining().is_none_or(|d| d.is_zero()) || shutdown.load(Ordering::Acquire) {
        let _ = upstream.shutdown(Shutdown::Both);
        unavailable(&mut client);
        return;
    }
    if client.set_nonblocking(true).is_err() {
        return;
    }
    let epoch = Uuid::new_v4();
    let geometry = geometry_message(epoch);
    if write_client(&mut client, handshake(key).as_bytes()).is_err()
        || write_client(&mut client, &client_frame(1, geometry.as_bytes())).is_err()
    {
        let _ = upstream.shutdown(Shutdown::Both);
        let _ = client.shutdown(Shutdown::Both);
        return;
    }
    let Ok(output) = client.try_clone() else {
        return;
    };
    let output_socket = Arc::new(Mutex::new(output.try_clone().ok()));
    let output_lock = Arc::clone(&output_socket);
    let credits = Arc::new((Mutex::new(Credits::default()), Condvar::new()));
    let worker_credits = Arc::clone(&credits);
    let upstream_writer = Arc::new(Mutex::new(upstream));
    let worker_writer = Arc::clone(&upstream_writer);
    let client_shutdown = client.socket().try_clone_private();
    let Ok(client_shutdown) = client_shutdown else {
        return;
    };
    std::thread::scope(|scope| {
        let worker = std::thread::Builder::new()
            .name("android-preview-media".into())
            .spawn_scoped(scope, move || {
                let mut reader = reader;
                let mut fragment: Option<u8> = None;
                let mut fragments = Vec::new();
                let mut announced = false;
                while let Ok((fin, opcode, payload)) = crate::device_hub::read_server_frame(
                    &mut reader,
                    Instant::now() + Duration::from_secs(24 * 60 * 60),
                    MAX_PACKET,
                ) {
                    if opcode == 9 {
                        let mut writer = worker_writer.lock().unwrap_or_else(|p| p.into_inner());
                        if crate::device_hub::write_client_frame(
                            &mut writer,
                            10,
                            &payload,
                            Instant::now() + IO_TIMEOUT,
                        )
                        .is_err()
                        {
                            break;
                        }
                        continue;
                    }
                    if opcode == 10 {
                        continue;
                    }
                    if opcode == 8 {
                        break;
                    }
                    let kind = if opcode == 0 {
                        let Some(kind) = fragment else { break };
                        kind
                    } else if matches!(opcode, 1 | 2) && fragment.is_none() {
                        opcode
                    } else {
                        break;
                    };
                    if fragments.len().saturating_add(payload.len()) > MAX_PACKET {
                        break;
                    }
                    fragments.extend_from_slice(&payload);
                    if !fin {
                        fragment = Some(kind);
                        continue;
                    }
                    fragment = None;
                    let mut packet = std::mem::take(&mut fragments);
                    if packet.is_empty() {
                        break;
                    }
                    let config = if kind == 1 {
                        let Ok(config) = serde_json::from_slice::<Value>(&packet) else {
                            break;
                        };
                        if config["ok"].is_boolean() {
                            let (lock, wake) = &*worker_credits;
                            let mut credit = lock.lock().unwrap_or_else(|p| p.into_inner());
                            // The helper may report a rejected unacknowledged video reset.
                            if config["ok"] == false && credit.pending == 0 {
                                continue;
                            }
                            let accepted = credit.acknowledge(&config);
                            wake.notify_all();
                            if !accepted {
                                break;
                            }
                            continue;
                        }
                        Some(config)
                    } else {
                        None
                    };
                    if worker_credits
                        .0
                        .lock()
                        .unwrap_or_else(|p| p.into_inner())
                        .cleaning
                    {
                        continue;
                    }
                    if let Some(config) = config {
                        if config["type"] != "video-session" {
                            continue;
                        }
                        if announced || config["size"] != size {
                            break;
                        }
                        packet = json!({"type": "video-session", "size": size})
                            .to_string()
                            .into_bytes();
                        announced = true;
                    }
                    let (lock, wake) = &*worker_credits;
                    let mut credit = lock.lock().unwrap_or_else(|p| p.into_inner());
                    while !credit.closed && !credit.cleaning && !credit.take(packet.len()) {
                        credit = wake.wait(credit).unwrap_or_else(|p| p.into_inner());
                    }
                    if credit.closed {
                        break;
                    }
                    if credit.cleaning {
                        continue;
                    }
                    drop(credit);
                    if shutdown.load(Ordering::Acquire) || remaining().is_none_or(|d| d.is_zero()) {
                        continue;
                    }
                    let mut output = output_lock.lock().unwrap_or_else(|p| p.into_inner());
                    if shutdown.load(Ordering::Acquire) || remaining().is_none_or(|d| d.is_zero()) {
                        continue;
                    }
                    let Some(stream) = output.as_mut() else { break };
                    if write_client(stream, &client_frame(kind, &packet)).is_err() {
                        break;
                    }
                }
                {
                    let (lock, wake) = &*worker_credits;
                    lock.lock().unwrap_or_else(|p| p.into_inner()).worker_done = true;
                    wake.notify_all();
                }
                let _ = client_shutdown.shutdown(Shutdown::Both);
            });
        let Ok(worker) = worker else {
            let _ = client.shutdown(Shutdown::Both);
            return;
        };
        let mut input = PreviewInput::new();
        let mut fragment: Option<Vec<u8>> = None;
        let mut reset_at: Option<Instant> = None;
        let mut window = Instant::now();
        let mut count = 0;
        let mut chunk = [0u8; 16 * 1024];
        'relay: loop {
            if shutdown.load(Ordering::Acquire) || remaining().is_none_or(|d| d.is_zero()) {
                break;
            }
            loop {
                let frame = match next_frame(&mut leftover) {
                    Ok(Some(frame)) => frame,
                    Ok(None) => break,
                    Err(()) => break 'relay,
                };
                let (fin, opcode, data) = frame;
                if opcode == 8 {
                    break 'relay;
                }
                if opcode == 9 {
                    let mut output = output_socket.lock().unwrap_or_else(|p| p.into_inner());
                    if output
                        .as_mut()
                        .is_none_or(|s| write_client(s, &client_frame(10, &data)).is_err())
                    {
                        break 'relay;
                    }
                    continue;
                }
                if opcode == 10 {
                    continue;
                }
                if opcode == 1 && fragment.is_none() {
                    fragment = Some(data);
                } else if opcode == 0 {
                    let Some(parts) = fragment.as_mut() else {
                        break 'relay;
                    };
                    if parts.len().saturating_add(data.len()) > MAX_INPUT {
                        break 'relay;
                    }
                    parts.extend_from_slice(&data);
                } else {
                    break 'relay;
                }
                if !fin {
                    continue;
                }
                let Some(data) = fragment.take() else {
                    break 'relay;
                };
                let Ok(value) = serde_json::from_slice::<Value>(&data) else {
                    break 'relay;
                };
                if value["type"] == "device-preview-credit" {
                    if data.len() > 512 {
                        break 'relay;
                    }
                    let (lock, wake) = &*credits;
                    let mut credit = lock.lock().unwrap_or_else(|p| p.into_inner());
                    if credit.grant(&value).is_none() {
                        break 'relay;
                    }
                    wake.notify_one();
                    continue;
                }
                let now = Instant::now();
                if shutdown.load(Ordering::Acquire) || remaining().is_none_or(|d| d.is_zero()) {
                    break 'relay;
                }
                if now.duration_since(window) >= Duration::from_secs(1) {
                    window = now;
                    count = 0;
                }
                count += 1;
                if count > 120 {
                    break 'relay;
                }
                {
                    let (lock, _) = &*credits;
                    let credit = lock.lock().unwrap_or_else(|p| p.into_inner());
                    if credit.failed || credit.worker_done || credit.pending >= 256 {
                        break 'relay;
                    }
                }
                let Ok(packet) = input.accept(&value, epoch, binding.control) else {
                    break 'relay;
                };
                let reset = packet.contains("\"type\":\"reset-video\"");
                if reset {
                    if reset_at
                        .is_some_and(|last| now.duration_since(last) < Duration::from_millis(500))
                    {
                        continue;
                    }
                    reset_at = Some(now);
                }
                let mut writer = upstream_writer.lock().unwrap_or_else(|p| p.into_inner());
                if shutdown.load(Ordering::Acquire) || remaining().is_none_or(|d| d.is_zero()) {
                    if !reset {
                        credits.0.lock().unwrap_or_else(|p| p.into_inner()).failed = true;
                    }
                    break 'relay;
                }
                {
                    let (lock, _) = &*credits;
                    if !reset {
                        lock.lock().unwrap_or_else(|p| p.into_inner()).pending += 1;
                    }
                }
                if crate::device_hub::write_client_frame(
                    &mut writer,
                    1,
                    packet.as_bytes(),
                    Instant::now() + IO_TIMEOUT,
                )
                .is_err()
                {
                    if !reset {
                        credits.0.lock().unwrap_or_else(|p| p.into_inner()).failed = true;
                    }
                    break 'relay;
                }
            }
            match client.read(&mut chunk) {
                Ok(0) => break,
                Ok(n) => {
                    if leftover.len().saturating_add(n) > MAX_INPUT + 14 + chunk.len() {
                        break;
                    }
                    leftover.extend_from_slice(&chunk[..n]);
                }
                Err(error) if error.kind() == ErrorKind::WouldBlock => {
                    let duration = remaining().unwrap_or_default();
                    if duration.is_zero()
                        || crate::http::wait_socket(
                            client.socket(),
                            false,
                            Some(Instant::now() + duration),
                        )
                        .is_err()
                    {
                        break;
                    }
                }
                Err(error) if error.kind() == ErrorKind::Interrupted => {}
                Err(_) => break,
            }
        }
        // Drain acknowledged input and releases before another control socket can start.
        let deadline = Instant::now() + Duration::from_millis(500);
        {
            let (lock, wake) = &*credits;
            lock.lock().unwrap_or_else(|p| p.into_inner()).cleaning = true;
            wake.notify_all();
        }
        {
            let mut writer = upstream_writer.lock().unwrap_or_else(|p| p.into_inner());
            for packet in input.release() {
                credits.0.lock().unwrap_or_else(|p| p.into_inner()).pending += 1;
                if crate::device_hub::write_client_frame(
                    &mut writer,
                    1,
                    packet.as_bytes(),
                    deadline,
                )
                .is_err()
                {
                    credits.0.lock().unwrap_or_else(|p| p.into_inner()).failed = true;
                    break;
                }
            }
        }
        let clean = {
            let (lock, wake) = &*credits;
            let mut credit = lock.lock().unwrap_or_else(|p| p.into_inner());
            while credit.pending != 0 && !credit.failed && !credit.worker_done {
                let Some(timeout) = deadline.checked_duration_since(Instant::now()) else {
                    break;
                };
                let (next, _) = wake
                    .wait_timeout(credit, timeout)
                    .unwrap_or_else(|p| p.into_inner());
                credit = next;
            }
            credit.pending == 0 && !credit.failed
        };
        if !clean && binding.control {
            managed.fail_control();
        }
        {
            let writer = upstream_writer.lock().unwrap_or_else(|p| p.into_inner());
            let _ = writer.shutdown(Shutdown::Both);
        }
        {
            let (lock, wake) = &*credits;
            lock.lock().unwrap_or_else(|p| p.into_inner()).closed = true;
            wake.notify_all();
        }
        let _ = output.shutdown(Shutdown::Both);
        let _ = worker.join();
    });
}

fn valid_size(size: &Value) -> bool {
    ["width", "height"].iter().all(|key| {
        size[*key]
            .as_u64()
            .is_some_and(|n| (1..=16384).contains(&n))
    })
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use super::*;

    #[test]
    fn target_is_bound_to_the_exact_loopback_device() {
        let raw = "ws://127.0.0.1:8123/vendor/serve-emu/ws?device=emulator-5554&frame-meta=1";
        assert!(target(raw, "emulator-5554", "hub-token").is_some());
        assert!(target(raw, "emulator-5556", "hub-token").is_none());
        assert!(target(raw, "emulator-5554", "bad\r\nheader").is_none());
        for invalid in [
            raw.replace("127.0.0.1", "192.0.2.1"),
            raw.replace("/serve-emu/ws", "/serve-sim/helper/ws"),
            raw.replace("frame-meta=1", "frame-meta=1&extra=1"),
            raw.replace("ws://", "wss://"),
        ] {
            assert!(target(&invalid, "emulator-5554", "hub-token").is_none());
        }
    }

    #[test]
    fn credits_are_bounded_and_consumed_per_packet() {
        let mut credits = Credits::default();
        let grant = |bytes, packets| {
            json!({
                "type": "device-preview-credit", "version": 1, "bytes": bytes, "packets": packets
            })
        };
        assert!(credits.grant(&grant(10, 1)).is_some());
        assert!(!credits.take(11));
        assert!(credits.take(10));
        assert!(!credits.take(1));
        assert!(
            credits
                .grant(&grant(MAX_CREDIT_BYTES, MAX_CREDIT_PACKETS))
                .is_some()
        );
        assert!(credits.grant(&grant(1, 1)).is_none());
        assert!(credits.take(MAX_PACKET));
        assert!(credits.grant(&grant(0, 1)).is_none());
    }

    #[test]
    fn acknowledgements_require_pending_success() {
        let mut credits = Credits {
            pending: 2,
            ..Credits::default()
        };
        assert!(credits.acknowledge(&json!({"ok":true})));
        assert!(credits.acknowledge(&json!({"ok":true})));
        assert_eq!(credits.pending, 0);
        assert!(!credits.acknowledge(&json!({"ok":true,"status":"completed"})));
        assert!(credits.failed);
        let mut rejected = Credits {
            pending: 1,
            ..Credits::default()
        };
        assert!(!rejected.acknowledge(&json!({"ok":false,"status":"failed"})));
        assert!(rejected.failed);
        assert_eq!(rejected.pending, 1);
    }

    #[test]
    fn client_frames_are_bounded_and_require_masking() {
        let mut partial = vec![0x81, 0x82, 1, 2, 3, 4, b'h' ^ 1];
        assert!(next_frame(&mut partial).unwrap().is_none());
        partial.push(b'i' ^ 2);
        let (fin, opcode, data) = next_frame(&mut partial).unwrap().unwrap();
        assert!(fin);
        assert_eq!(opcode, 1);
        assert_eq!(data, b"hi");
        assert!(partial.is_empty());
        assert!(next_frame(&mut vec![0x81, 2, b'h', b'i']).is_err());
        assert!(next_frame(&mut vec![0x81, 0xff, 0, 0, 0, 0, 0, 1, 0, 1]).is_err());
    }
}
