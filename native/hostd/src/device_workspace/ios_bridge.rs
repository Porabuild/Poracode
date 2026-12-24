//! Relays a simulator's live preview between one client and the hub: input
//! and screen changes over one websocket, the H.264 stream over another.

use std::io::{BufReader, ErrorKind, Read, Write};
use std::net::{IpAddr, Ipv4Addr, Shutdown, SocketAddr, TcpStream};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Condvar, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use uuid::Uuid;

use super::bridge::{
    Credits, IO_TIMEOUT, client_frame, geometry_message, handshake, next_frame, open_socket,
    unavailable, write_client,
};
use super::ios_input::{IosInput, screen_config};
use crate::http::Connection;
use crate::socket::PrivateClone as _;

const MAX_MESSAGE: usize = 64 * 1024;
const MAX_HELPER_MESSAGE: usize = 16 * 1024;
const MAX_ENVELOPE: u32 = 2 * 1024 * 1024;
const MAX_INPUT_PER_SECOND: u32 = 120;
/// A stream that moves nothing for this long is over.
const IDLE: Duration = Duration::from_secs(30);
const RELEASE_TIMEOUT: Duration = Duration::from_millis(500);

#[derive(Clone, Copy)]
pub(super) struct Upstream<'a> {
    pub origin: &'a str,
    pub token: &'a str,
    pub udid: &'a str,
}

impl Upstream<'_> {
    fn address(&self) -> Option<SocketAddr> {
        let port = self
            .origin
            .strip_prefix("http://127.0.0.1:")?
            .parse()
            .ok()?;
        Some(SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), port))
    }

    /// The simulator's H.264 stream, positioned at its first byte. HTTP/1.0
    /// keeps the body free of transfer framing.
    fn video(&self) -> Option<BufReader<TcpStream>> {
        let address = self.address()?;
        let mut stream = TcpStream::connect_timeout(&address, IO_TIMEOUT).ok()?;
        stream.set_write_timeout(Some(IO_TIMEOUT)).ok()?;
        write!(
            stream,
            "GET /vendor/serve-sim/helper/{}/stream.avcc HTTP/1.0\r\nHost: {address}\r\nAuthorization: Bearer {}\r\n\r\n",
            self.udid, self.token
        )
        .ok()?;
        let mut reader = BufReader::new(stream);
        let head = crate::device_hub::read_handshake_headers(
            &mut reader,
            Instant::now() + IDLE,
            16 * 1024,
        )
        .ok()?;
        let mut headers = [httparse::EMPTY_HEADER; 64];
        let mut response = httparse::Response::new(&mut headers);
        response.parse(&head).ok()?;
        let framed = response
            .headers
            .iter()
            .any(|header| header.name.eq_ignore_ascii_case("transfer-encoding"));
        (response.code == Some(200) && !framed).then_some(reader)
    }
}

/// Follows the stream's length-prefixed envelopes, so that an oversized or
/// unknown one never reaches the client's decoder.
#[derive(Default)]
struct Envelopes {
    header: u32,
    header_bytes: u8,
    remaining: u32,
    tagged: bool,
}

impl Envelopes {
    fn follow(&mut self, mut bytes: &[u8]) -> bool {
        while let Some(&first) = bytes.first() {
            if self.remaining == 0 {
                self.header = self.header << 8 | u32::from(first);
                self.header_bytes += 1;
                bytes = &bytes[1..];
                if self.header_bytes == 4 {
                    if !(1..=MAX_ENVELOPE).contains(&self.header) {
                        return false;
                    }
                    *self = Self {
                        remaining: self.header,
                        ..Self::default()
                    };
                }
                continue;
            }
            if !self.tagged {
                if !(1..=4).contains(&first) {
                    return false;
                }
                self.tagged = true;
            }
            let count = bytes.len().min(self.remaining as usize);
            self.remaining -= count as u32;
            bytes = &bytes[count..];
        }
        true
    }
}

/// The client's side: what it may still be sent, and the socket to send on.
struct Link {
    credits: Mutex<Credits>,
    wake: Condvar,
    output: Mutex<Connection>,
}

impl Link {
    fn accept(client: &mut Connection, key: &str) -> Option<Self> {
        client.set_nonblocking(true).ok()?;
        write_client(client, handshake(key).as_bytes()).ok()?;
        Some(Self {
            credits: Mutex::default(),
            wake: Condvar::new(),
            output: Mutex::new(client.try_clone().ok()?),
        })
    }

    fn credits(&self) -> MutexGuard<'_, Credits> {
        self.credits.lock().unwrap_or_else(|p| p.into_inner())
    }

    fn send(&self, opcode: u8, data: &[u8]) -> bool {
        let mut output = self.output.lock().unwrap_or_else(|p| p.into_inner());
        write_client(&mut output, &client_frame(opcode, data)).is_ok()
    }

    /// Sends once the client has room; false once it is gone or idle too long.
    fn deliver(&self, opcode: u8, data: &[u8], idle: Option<Duration>) -> bool {
        let deadline = idle.map(|idle| Instant::now() + idle);
        let mut credits = self.credits();
        while !credits.closed && !credits.take(data.len()) {
            credits = match deadline {
                None => self.wake.wait(credits).unwrap_or_else(|p| p.into_inner()),
                Some(deadline) => {
                    let Some(left) = deadline.checked_duration_since(Instant::now()) else {
                        return false;
                    };
                    self.wake
                        .wait_timeout(credits, left)
                        .unwrap_or_else(|p| p.into_inner())
                        .0
                }
            };
        }
        let closed = credits.closed;
        drop(credits);
        !closed && self.send(opcode, data)
    }

    fn close(&self) {
        self.credits().closed = true;
        self.wake.notify_all();
    }

    fn worker_done(&self) {
        self.credits().worker_done = true;
        self.wake.notify_all();
    }

    /// None if this is no credit message, false if it is an invalid one.
    fn grant(&self, message: &[u8], value: &Value) -> Option<bool> {
        if value["type"] != "device-preview-credit" {
            return None;
        }
        let granted = message.len() <= 512 && self.credits().grant(value).is_some();
        self.wake.notify_all();
        Some(granted)
    }
}

/// Reads the client's text messages.
struct Messages<'a> {
    client: &'a mut Connection,
    buffer: Vec<u8>,
    fragments: Option<Vec<u8>>,
    link: &'a Link,
    shutdown: &'a AtomicBool,
    remaining: &'a (dyn Fn() -> Option<Duration> + Sync),
}

impl Messages<'_> {
    /// The next message, or None once the preview must end.
    fn next(&mut self) -> Option<Vec<u8>> {
        let mut chunk = [0u8; 16 * 1024];
        loop {
            let left = (self.remaining)().filter(|left| !left.is_zero())?;
            if self.shutdown.load(Ordering::Acquire) {
                return None;
            }
            if let Some((fin, opcode, data)) = next_frame(&mut self.buffer).ok()? {
                match opcode {
                    9 => {
                        if !self.link.send(10, &data) {
                            return None;
                        }
                        continue;
                    }
                    10 => continue,
                    1 if self.fragments.is_none() => self.fragments = Some(data),
                    0 => {
                        let parts = self.fragments.as_mut()?;
                        if parts.len() + data.len() > MAX_MESSAGE {
                            return None;
                        }
                        parts.extend_from_slice(&data);
                    }
                    _ => return None,
                }
                if fin {
                    return self.fragments.take();
                }
                continue;
            }
            match self.client.read(&mut chunk) {
                Ok(0) => return None,
                Ok(count) => {
                    if self.buffer.len() + count > MAX_MESSAGE + 14 + chunk.len() {
                        return None;
                    }
                    self.buffer.extend_from_slice(&chunk[..count]);
                }
                Err(error) if error.kind() == ErrorKind::WouldBlock => {
                    crate::http::wait_socket(
                        self.client.socket(),
                        false,
                        Some(Instant::now() + left),
                    )
                    .ok()?;
                }
                Err(error) if error.kind() == ErrorKind::Interrupted => {}
                Err(_) => return None,
            }
        }
    }
}

/// Streams video to the client, only as fast as it hands out credit.
pub(super) fn serve_video(
    upstream: Upstream<'_>,
    mut client: Connection,
    leftover: Vec<u8>,
    key: &str,
    shutdown: &AtomicBool,
    remaining: &(dyn Fn() -> Option<Duration> + Sync),
) {
    let opened = upstream.video().and_then(|video| {
        let closer = video.get_ref().try_clone_private().ok()?;
        Some((video, closer, client.socket().try_clone_private().ok()?))
    });
    let Some((mut video, closer, client_closer)) = opened else {
        unavailable(&mut client);
        return;
    };
    let Some(link) = Link::accept(&mut client, key) else {
        return;
    };
    let link = &link;
    std::thread::scope(|scope| {
        let worker = std::thread::Builder::new()
            .name("ios-preview-video".into())
            .spawn_scoped(scope, move || {
                let mut envelopes = Envelopes::default();
                let mut buffer = vec![0u8; 64 * 1024];
                if video.get_ref().set_read_timeout(Some(IDLE)).is_ok() {
                    while let Ok(count) = video.read(&mut buffer) {
                        let bytes = &buffer[..count];
                        if count == 0
                            || !envelopes.follow(bytes)
                            || remaining().is_none_or(|left| left.is_zero())
                            || !link.deliver(2, bytes, Some(IDLE))
                        {
                            break;
                        }
                    }
                }
                let _ = client_closer.shutdown(Shutdown::Both);
            });
        if worker.is_ok() {
            let mut messages = Messages {
                client: &mut client,
                buffer: leftover,
                fragments: None,
                link,
                shutdown,
                remaining,
            };
            while let Some(message) = messages.next() {
                let value = serde_json::from_slice(&message).unwrap_or(Value::Null);
                if link.grant(&message, &value) != Some(true) {
                    break;
                }
            }
        }
        link.close();
        let _ = closer.shutdown(Shutdown::Both);
        let _ = client.shutdown(Shutdown::Both);
    });
}

/// The hub's side of the input socket. One lock keeps input of an old surface
/// from being written after the surface changed.
struct Helper {
    writer: TcpStream,
    input: IosInput,
    epoch: Uuid,
    surface: Option<Value>,
}

impl Helper {
    fn write(&mut self, opcode: u8, data: &[u8], timeout: Duration) -> bool {
        crate::device_hub::write_client_frame(
            &mut self.writer,
            opcode,
            data,
            Instant::now() + timeout,
        )
        .is_ok()
    }

    fn release(&mut self) -> bool {
        self.input
            .release()
            .iter()
            .all(|packet| self.write(2, packet, RELEASE_TIMEOUT))
    }

    /// Notes the screen a config describes. A fold or rotation starts a new
    /// epoch, which the client must name to touch the new surface.
    fn resurface(&mut self, config: &Value) -> Option<Uuid> {
        let surface = json!([config["width"], config["height"], config["orientation"]]);
        let changed = self.surface.as_ref().is_some_and(|old| *old != surface);
        self.surface = Some(surface);
        if !changed {
            return None;
        }
        self.release();
        self.epoch = Uuid::new_v4();
        Some(self.epoch)
    }
}

/// Passes one hub message on to the client; None if it is not one of the two
/// kinds a client may see.
fn forward(link: &Link, helper: &Mutex<Helper>, message: &[u8]) -> Option<()> {
    if message == [0x83] {
        link.deliver(2, message, None);
        return Some(());
    }
    let config = screen_config(message.strip_prefix(&[0x82])?)?;
    if config["width"] == 0 || config["height"] == 0 {
        // The helper has not seen a frame yet.
        return Some(());
    }
    let epoch = helper
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .resurface(&config);
    if let Some(epoch) = epoch {
        link.deliver(1, geometry_message(epoch).as_bytes(), None);
    }
    let mut packet = vec![0x82];
    packet.extend_from_slice(config.to_string().as_bytes());
    link.deliver(2, &packet, None);
    Some(())
}

fn relay_helper(link: &Link, helper: &Mutex<Helper>, mut reader: BufReader<TcpStream>) {
    let mut message = Vec::new();
    // The helper speaks only when the screen changes, so silence is healthy.
    while let Ok((fin, opcode, data)) = crate::device_hub::read_server_frame(
        &mut reader,
        Instant::now() + Duration::from_secs(24 * 60 * 60),
        MAX_HELPER_MESSAGE,
    ) {
        match opcode {
            9 => {
                let mut helper = helper.lock().unwrap_or_else(|p| p.into_inner());
                if !helper.write(10, &data, IO_TIMEOUT) {
                    return;
                }
            }
            10 => {}
            0 | 2 => {
                if (opcode == 2) != message.is_empty()
                    || message.len() + data.len() > MAX_HELPER_MESSAGE
                {
                    return;
                }
                message.extend_from_slice(&data);
                if fin && forward(link, helper, &std::mem::take(&mut message)).is_none() {
                    return;
                }
            }
            _ => return,
        }
    }
}

/// Passes screen changes to the client and its input to the simulator.
pub(super) fn serve_input(
    upstream: Upstream<'_>,
    mut client: Connection,
    leftover: Vec<u8>,
    key: &str,
    shutdown: &AtomicBool,
    remaining: &(dyn Fn() -> Option<Duration> + Sync),
) {
    let opened = upstream.address().and_then(|address| {
        let target = format!("/vendor/serve-sim/helper/ws?device={}", upstream.udid);
        let (writer, reader) = open_socket(address, &target, upstream.token)?;
        Some((writer, reader, client.socket().try_clone_private().ok()?))
    });
    let Some((writer, reader, client_closer)) = opened else {
        unavailable(&mut client);
        return;
    };
    let Some(link) = Link::accept(&mut client, key) else {
        return;
    };
    let epoch = Uuid::new_v4();
    if !link.send(1, geometry_message(epoch).as_bytes()) {
        return;
    }
    let helper = Mutex::new(Helper {
        writer,
        input: IosInput::default(),
        epoch,
        surface: None,
    });
    let (link, helper) = (&link, &helper);
    std::thread::scope(|scope| {
        let worker = std::thread::Builder::new()
            .name("ios-preview-input".into())
            .spawn_scoped(scope, move || {
                relay_helper(link, helper, reader);
                link.worker_done();
                let _ = client_closer.shutdown(Shutdown::Both);
            });
        if worker.is_ok() {
            let mut messages = Messages {
                client: &mut client,
                buffer: leftover,
                fragments: None,
                link,
                shutdown,
                remaining,
            };
            relay_client(&mut messages, link, helper);
        }
        link.close();
        let _ = client.shutdown(Shutdown::Both);
        {
            // Let go of what this client still presses, and let the hub read
            // it before the socket goes.
            let mut helper = helper.lock().unwrap_or_else(|p| p.into_inner());
            helper.release();
            helper.write(8, &[], RELEASE_TIMEOUT);
            let _ = helper.writer.shutdown(Shutdown::Write);
        }
        if worker.is_ok() {
            let _ = link
                .wake
                .wait_timeout_while(link.credits(), RELEASE_TIMEOUT, |credits| {
                    !credits.worker_done
                });
        }
        let helper = helper.lock().unwrap_or_else(|p| p.into_inner());
        let _ = helper.writer.shutdown(Shutdown::Both);
    });
}

fn relay_client(messages: &mut Messages<'_>, link: &Link, helper: &Mutex<Helper>) {
    let mut second = Instant::now();
    let mut count = 0;
    while let Some(message) = messages.next() {
        let Ok(value) = serde_json::from_slice::<Value>(&message) else {
            return;
        };
        match link.grant(&message, &value) {
            Some(true) => continue,
            Some(false) => return,
            None => {}
        }
        if second.elapsed() >= Duration::from_secs(1) {
            second = Instant::now();
            count = 0;
        }
        count += 1;
        if count > MAX_INPUT_PER_SECOND {
            return;
        }
        let mut helper = helper.lock().unwrap_or_else(|p| p.into_inner());
        if helper.surface.is_none() {
            // Nothing is on screen to touch yet.
            continue;
        }
        let epoch = helper.epoch;
        let Some(packet) = helper.input.accept(&value, epoch) else {
            return;
        };
        if !helper.write(2, &packet, IO_TIMEOUT) {
            return;
        }
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests;
