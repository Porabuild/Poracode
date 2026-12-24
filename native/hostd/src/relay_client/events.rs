use super::*;
use std::collections::{HashMap, VecDeque};
use std::net::SocketAddr;
use std::sync::Condvar;
use std::sync::atomic::AtomicUsize;
use std::sync::mpsc::{self, SyncSender};

const MAX_CHANNELS: usize = 32;
const MAX_MESSAGE: usize = 8 * 1024 * 1024;
const MAX_QUEUED: usize = 16 * 1024 * 1024;
const MAX_CHANNEL_QUEUED: usize = 8 * 1024 * 1024;
const QUEUE_MESSAGES: usize = 64;
/// Bounds the per-message overhead; `MAX_QUEUED` bounds the payload.
const MAX_OUTBOUND_MESSAGES: usize = 8 * 1024;
/// Past this backlog a slow link skips stream frames instead of queueing them.
const DROPPABLE_BACKLOG: usize = 1_500_000;
// Leave room for the upgrade headers within the host's 128 KiB request head.
pub(super) const MAX_PATH_BYTES: usize = 128 * 1024 - 1024;

pub struct EventTarget {
    pub target: SocketAddr,
    pub tls: Option<String>,
    pub hop: String,
    pub forward_registry: Option<Arc<crate::forward_registry::ForwardRegistry>>,
}

struct Channel {
    /// The host's own event stream rather than a forwarded socket.
    event_stream: bool,
    closed: AtomicBool,
    close_queued: AtomicBool,
    socket: Mutex<Option<TcpStream>>,
    sender: Mutex<Option<SyncSender<Packet>>>,
    bytes: Arc<AtomicUsize>,
}

impl Channel {
    fn new(sender: Option<SyncSender<Packet>>) -> Self {
        Self {
            event_stream: false,
            closed: AtomicBool::new(false),
            close_queued: AtomicBool::new(false),
            socket: Mutex::new(None),
            sender: Mutex::new(sender),
            bytes: Arc::new(AtomicUsize::new(0)),
        }
    }

    fn close(&self) {
        self.closed.store(true, Ordering::SeqCst);
        lock(&self.sender).take();
        if let Some(socket) = lock(&self.socket).take() {
            let _ = socket.shutdown(Shutdown::Both);
        }
    }
}

struct Packet {
    opcode: u8,
    data: Vec<u8>,
    channel_bytes: Arc<AtomicUsize>,
    total_bytes: Arc<AtomicUsize>,
}

impl Drop for Packet {
    fn drop(&mut self) {
        self.channel_bytes
            .fetch_sub(self.data.len(), Ordering::SeqCst);
        self.total_bytes
            .fetch_sub(self.data.len(), Ordering::SeqCst);
    }
}

struct OutboundMessage {
    id: String,
    channel: Arc<Channel>,
    data: Option<(u8, Vec<u8>)>,
}

/// Frames a client can do without: the next browser frame replaces this one,
/// and only a cursor-synced terminal stream has to be complete.
fn droppable(data: &[u8]) -> bool {
    #[derive(serde::Deserialize)]
    struct Head<'a> {
        #[serde(borrow, rename = "type")]
        kind: std::borrow::Cow<'a, str>,
        #[serde(rename = "cursorSync")]
        cursor_sync: Option<serde::de::IgnoredAny>,
    }
    serde_json::from_slice::<Head<'_>>(data).is_ok_and(|head| {
        head.kind == "browser-frame"
            || (head.kind == "terminal-output" && head.cursor_sync.is_none())
    })
}

#[derive(Default)]
struct Outbound {
    queue: VecDeque<OutboundMessage>,
    bytes: usize,
    active: Option<(String, Arc<Channel>, Instant)>,
    stopped: bool,
}

struct State {
    channels: Mutex<HashMap<String, Arc<Channel>>>,
    outbound: Mutex<Outbound>,
    wake: Condvar,
    workers: AtomicUsize,
    bytes: Arc<AtomicUsize>,
    target: EventTarget,
    writer: Arc<Mutex<RelayTransport>>,
    socket: TcpStream,
}

impl State {
    fn abort(&self) {
        {
            let mut outbound = lock(&self.outbound);
            outbound.stopped = true;
            outbound.queue.clear();
            outbound.bytes = 0;
        }
        let _ = self.socket.shutdown(Shutdown::Both);
        self.wake.notify_all();
    }

    fn enqueue(
        &self,
        id: &str,
        channel: &Arc<Channel>,
        data: Option<(u8, Vec<u8>)>,
    ) -> io::Result<()> {
        let mut outbound = lock(&self.outbound);
        if outbound.stopped
            || !lock(&self.channels)
                .get(id)
                .is_some_and(|current| Arc::ptr_eq(current, channel))
        {
            return Err(io::Error::new(
                io::ErrorKind::NotConnected,
                "channel closed",
            ));
        }
        let len = data.as_ref().map_or(0, |(_, bytes)| bytes.len());
        if channel.event_stream
            && (outbound.bytes > DROPPABLE_BACKLOG
                || outbound.queue.len() >= MAX_OUTBOUND_MESSAGES / 2)
            && let Some((OP_TEXT, bytes)) = &data
            && droppable(bytes)
        {
            return Ok(());
        }
        // A close notice has no payload, and refusing one would cost the whole
        // link, so each channel has a place beyond the data limit.
        let limit = MAX_OUTBOUND_MESSAGES + if data.is_none() { MAX_CHANNELS } else { 0 };
        if outbound.queue.len() >= limit || outbound.bytes.saturating_add(len) > MAX_QUEUED {
            return Err(io::Error::new(
                io::ErrorKind::WouldBlock,
                "relay output congested",
            ));
        }
        outbound.bytes += len;
        outbound.queue.push_back(OutboundMessage {
            id: id.to_owned(),
            channel: Arc::clone(channel),
            data,
        });
        self.wake.notify_all();
        Ok(())
    }

    fn close_channel(&self, id: &str, channel: &Arc<Channel>) {
        channel.close();
        if !channel.close_queued.swap(true, Ordering::SeqCst)
            && self.enqueue(id, channel, None).is_err()
        {
            let current = lock(&self.channels)
                .get(id)
                .is_some_and(|entry| Arc::ptr_eq(entry, channel));
            if current {
                self.abort();
            }
        }
    }
}

fn outbound_worker(state: Arc<State>) {
    loop {
        let message = {
            let mut outbound = lock(&state.outbound);
            loop {
                if outbound.stopped {
                    return;
                }
                if let Some(message) = outbound.queue.pop_front() {
                    let len = message.data.as_ref().map_or(0, |(_, bytes)| bytes.len());
                    outbound.bytes -= len;
                    if !lock(&state.channels)
                        .get(&message.id)
                        .is_some_and(|current| Arc::ptr_eq(current, &message.channel))
                    {
                        continue;
                    }
                    // Timed from the write, not the wait behind a slow link.
                    outbound.active = Some((
                        message.id.clone(),
                        Arc::clone(&message.channel),
                        Instant::now() + WRITE_TIMEOUT,
                    ));
                    state.wake.notify_all();
                    break message;
                }
                outbound = state
                    .wake
                    .wait(outbound)
                    .unwrap_or_else(|error| error.into_inner());
            }
        };
        let result = match &message.data {
            Some((OP_TEXT, data)) => match std::str::from_utf8(data) {
                Ok(text) => write_text(
                    &state.writer,
                    &json!({"t":"ws-data","id":message.id,"data":text}),
                ),
                Err(_) => Err(io::Error::new(io::ErrorKind::InvalidData, "invalid text")),
            },
            Some((OP_BINARY, data)) => {
                let mut envelope = Vec::with_capacity(3 + message.id.len() + data.len());
                envelope.push(1);
                let Ok(id_len) = u16::try_from(message.id.len()) else {
                    state.abort();
                    return;
                };
                envelope.extend_from_slice(&id_len.to_be_bytes());
                envelope.extend_from_slice(message.id.as_bytes());
                envelope.extend_from_slice(data);
                super::write_control_frame(&state.writer, OP_BINARY, &envelope)
            }
            None => write_text(&state.writer, &json!({"t":"ws-close","id":message.id})),
            _ => Err(io::Error::new(io::ErrorKind::InvalidData, "invalid opcode")),
        };
        {
            let mut outbound = lock(&state.outbound);
            outbound.active = None;
            if message.data.is_none() {
                let mut channels = lock(&state.channels);
                if channels
                    .get(&message.id)
                    .is_some_and(|current| Arc::ptr_eq(current, &message.channel))
                {
                    channels.remove(&message.id);
                }
            }
            state.wake.notify_all();
        }
        if result.is_err() {
            state.abort();
            return;
        }
    }
}

fn write_watchdog(state: Arc<State>) {
    let mut outbound = lock(&state.outbound);
    loop {
        if outbound.stopped {
            return;
        }
        if let Some((_, _, deadline)) = &outbound.active {
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                outbound.stopped = true;
                outbound.queue.clear();
                outbound.bytes = 0;
                drop(outbound);
                let _ = state.socket.shutdown(Shutdown::Both);
                state.wake.notify_all();
                return;
            }
            let (guard, _) = state
                .wake
                .wait_timeout(outbound, remaining)
                .unwrap_or_else(|error| error.into_inner());
            outbound = guard;
        } else {
            outbound = state
                .wake
                .wait(outbound)
                .unwrap_or_else(|error| error.into_inner());
        }
    }
}

pub(super) struct Events(Arc<State>);

impl Events {
    pub(super) fn new(target: EventTarget, writer: Arc<Mutex<RelayTransport>>) -> io::Result<Self> {
        let socket = lock(&writer).socket().try_clone_private()?;
        let state = Arc::new(State {
            channels: Mutex::new(HashMap::new()),
            outbound: Mutex::new(Outbound::default()),
            wake: Condvar::new(),
            workers: AtomicUsize::new(0),
            bytes: Arc::new(AtomicUsize::new(0)),
            target,
            writer,
            socket,
        });
        let worker = Arc::clone(&state);
        let _ = thread::Builder::new()
            .name("relay-events-output".to_owned())
            .spawn(move || outbound_worker(worker))?;
        let watchdog = Arc::clone(&state);
        if let Err(error) = thread::Builder::new()
            .name("relay-events-deadline".to_owned())
            .spawn(move || write_watchdog(watchdog))
        {
            state.abort();
            return Err(error);
        }
        Ok(Self(state))
    }

    pub(super) fn close(&self) {
        self.0.abort();
        let channels: Vec<_> = lock(&self.0.channels)
            .drain()
            .map(|(_, channel)| channel)
            .collect();
        for channel in channels {
            channel.close();
        }
    }

    pub(super) fn binary(&self, payload: &[u8]) {
        if let Some((id, data)) = decode_binary(payload) {
            self.send(id, OP_BINARY, data);
        }
    }

    pub(super) fn frame(&self, value: &Value) {
        let Some(id) = value
            .get("id")
            .and_then(Value::as_str)
            .filter(|id| valid_id(id))
        else {
            return;
        };
        match value.get("t").and_then(Value::as_str) {
            Some("ws-open") => {
                let path = value.get("path").and_then(Value::as_str);
                let Some(path) = path else {
                    self.reject(id, None);
                    return;
                };
                let forward = if let Some(raw) = value.get("forward") {
                    let forward = self
                        .0
                        .target
                        .forward_registry
                        .as_deref()
                        .and_then(|registry| {
                            let context = parse_forward_context(raw)?;
                            let cookie = value.get("cookie")?.as_str()?;
                            forward_ws::authorize(registry, &context, cookie, path)
                        });
                    let Some(forward) = forward else {
                        self.reject(id, None);
                        return;
                    };
                    Some(forward)
                } else {
                    if !valid_path(path) {
                        self.reject(id, None);
                        return;
                    }
                    None
                };
                self.open(id, path, forward);
            }
            Some("ws-data") => {
                if let Some(data) = value.get("data").and_then(Value::as_str) {
                    self.send(id, OP_TEXT, data.as_bytes());
                }
            }
            Some("ws-close") => {
                let channel = lock(&self.0.channels).remove(id);
                if let Some(channel) = channel {
                    channel.close();
                }
            }
            _ => {}
        }
    }

    fn reject(&self, id: &str, expected: Option<&Arc<Channel>>) {
        let channel = {
            let mut channels = lock(&self.0.channels);
            if let Some(expected) = expected
                && !channels
                    .get(id)
                    .is_some_and(|current| Arc::ptr_eq(current, expected))
            {
                return;
            }
            Arc::clone(
                channels
                    .entry(id.to_owned())
                    .or_insert_with(|| Arc::new(Channel::new(None))),
            )
        };
        self.0.close_channel(id, &channel);
    }

    fn open(&self, id: &str, path: &str, forward: Option<forward_ws::Forward>) {
        // A frame already being written cannot be retracted. Disconnect before
        // accepting a replacement for that id so a partial frame cannot leak
        // into the next generation of the channel.
        let outbound = lock(&self.0.outbound);
        if outbound.stopped
            || outbound
                .active
                .as_ref()
                .is_some_and(|(active, _, _)| active == id)
        {
            drop(outbound);
            self.0.abort();
            return;
        }
        let mut channels = lock(&self.0.channels);
        let old = channels.remove(id);
        if self
            .0
            .workers
            .try_update(Ordering::SeqCst, Ordering::SeqCst, |n| {
                (n < MAX_CHANNELS).then_some(n + 1)
            })
            .is_err()
        {
            if let Some(old) = old {
                channels.insert(id.to_owned(), Arc::clone(&old));
                drop(channels);
                drop(outbound);
                self.0.close_channel(id, &old);
            } else {
                drop(channels);
                drop(outbound);
                self.reject(id, None);
            }
            return;
        }
        let (sender, receiver) = mpsc::sync_channel(QUEUE_MESSAGES);
        let channel = Arc::new(Channel {
            event_stream: forward.is_none(),
            ..Channel::new(Some(sender))
        });
        channels.insert(id.to_owned(), Arc::clone(&channel));
        let state = Arc::clone(&self.0);
        let id = id.to_owned();
        let path = path.to_owned();
        drop(channels);
        drop(outbound);
        if let Some(old) = old {
            old.close();
        }
        let worker_state = Arc::clone(&state);
        let worker_channel = Arc::clone(&channel);
        let worker_id = id.clone();
        let result = thread::Builder::new()
            .name("relay-local-ws".to_owned())
            .spawn(move || {
                run_channel(
                    &worker_state,
                    &worker_channel,
                    &worker_id,
                    &path,
                    forward,
                    receiver,
                );
                worker_state.close_channel(&worker_id, &worker_channel);
                worker_state.workers.fetch_sub(1, Ordering::SeqCst);
            });
        if result.is_err() {
            state.close_channel(&id, &channel);
            state.workers.fetch_sub(1, Ordering::SeqCst);
        }
    }

    fn send(&self, id: &str, opcode: u8, data: &[u8]) {
        let channels = lock(&self.0.channels);
        let Some(channel) = channels.get(id) else {
            return;
        };
        let sender_guard = lock(&channel.sender);
        let Some(sender) = sender_guard.as_ref() else {
            return;
        };
        let len = data.len();
        let reserved = len <= MAX_MESSAGE
            && channel
                .bytes
                .try_update(Ordering::SeqCst, Ordering::SeqCst, |n| {
                    n.checked_add(len).filter(|n| *n <= MAX_CHANNEL_QUEUED)
                })
                .is_ok();
        let total = reserved
            && self
                .0
                .bytes
                .try_update(Ordering::SeqCst, Ordering::SeqCst, |n| {
                    n.checked_add(len).filter(|n| *n <= MAX_QUEUED)
                })
                .is_ok();
        if reserved && !total {
            channel.bytes.fetch_sub(len, Ordering::SeqCst);
        }
        let failed = if total {
            let packet = Packet {
                opcode,
                data: data.to_vec(),
                channel_bytes: Arc::clone(&channel.bytes),
                total_bytes: Arc::clone(&self.0.bytes),
            };
            sender.try_send(packet).is_err()
        } else {
            true
        };
        let channel = Arc::clone(channel);
        drop(sender_guard);
        drop(channels);
        if failed {
            self.reject(id, Some(&channel));
        }
    }
}

impl Drop for Events {
    fn drop(&mut self) {
        self.close();
    }
}

fn valid_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 128
}

fn valid_path(path: &str) -> bool {
    path.starts_with("/ws?")
        && path.len() > 4
        && path.len() <= MAX_PATH_BYTES
        && path
            .bytes()
            .all(|byte| (0x21..=0x7e).contains(&byte) && byte != b'#' && byte != b'\\')
}

fn decode_binary(payload: &[u8]) -> Option<(&str, &[u8])> {
    if payload.len() < 3 || payload[0] != 1 {
        return None;
    }
    let len = usize::from(u16::from_be_bytes([payload[1], payload[2]]));
    if len == 0 || len > 128 || payload.len() < 3 + len {
        return None;
    }
    Some((
        std::str::from_utf8(&payload[3..3 + len]).ok()?,
        &payload[3 + len..],
    ))
}

fn publish(
    state: &State,
    channel: &Arc<Channel>,
    id: &str,
    opcode: u8,
    data: Vec<u8>,
) -> io::Result<()> {
    if opcode == OP_TEXT && std::str::from_utf8(&data).is_err() {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "invalid text"));
    }
    state.enqueue(id, channel, Some((opcode, data)))
}

fn save_socket(channel: &Channel, socket: &TcpStream) -> Option<()> {
    let mut saved = lock(&channel.socket);
    if channel.closed.load(Ordering::SeqCst) {
        return None;
    }
    *saved = Some(socket.try_clone_private().ok()?);
    Some(())
}

fn local_stream(state: &State, channel: &Channel, path: &str) -> Option<RelayTransport> {
    let socket = TcpStream::connect_timeout(&state.target.target, HANDSHAKE_TIMEOUT).ok()?;
    socket.set_nodelay(true).ok()?;
    socket.set_read_timeout(Some(HANDSHAKE_TIMEOUT)).ok()?;
    socket.set_write_timeout(Some(HANDSHAKE_TIMEOUT)).ok()?;
    save_socket(channel, &socket)?;
    let mut stream = if let Some(fingerprint) = &state.target.tls {
        let pinned = crate::managed_tls::pinned_local_stream(socket, fingerprint).ok()?;
        pinned.sock.set_nonblocking(true).ok()?;
        RelayTransport::tls(pinned.conn, pinned.sock).ok()?
    } else {
        RelayTransport::Plain(socket)
    };
    let key = base64_encode(&Uuid::new_v4().into_bytes());
    let request = format!(
        "GET {path} HTTP/1.1\r\nHost: {}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\nX-Poracode-Relay-Request: {}\r\n\r\n",
        state.target.target, state.target.hop
    );
    stream.write_all(request.as_bytes()).ok()?;
    stream.flush().ok()?;
    let head = read_handshake_head(&mut stream).ok()?;
    validate_handshake(&head, &key).ok()?;
    Some(stream)
}

fn run_channel(
    state: &State,
    channel: &Arc<Channel>,
    id: &str,
    path: &str,
    forward: Option<forward_ws::Forward>,
    receiver: mpsc::Receiver<Packet>,
) {
    let (stream, _forward_guard) = if let Some(forward) = forward {
        let Some((stream, guard)) =
            forward_ws::connect(forward, path, |socket| save_socket(channel, socket))
        else {
            return;
        };
        (stream, Some(guard))
    } else {
        let Some(stream) = local_stream(state, channel, path) else {
            return;
        };
        (stream, None)
    };
    if save_socket(channel, stream.socket()).is_none() {
        let _ = stream.shutdown(Shutdown::Both);
        return;
    }
    let Ok(writer) = stream.duplicate() else {
        return;
    };
    let writer = Arc::new(Mutex::new(writer));
    let local_writer = Arc::clone(&writer);
    let local_channel = Arc::clone(channel);
    let write_worker = thread::Builder::new()
        .name("relay-local-ws-write".to_owned())
        .spawn(move || {
            while let Ok(packet) = receiver.recv() {
                if local_channel.closed.load(Ordering::SeqCst) {
                    break;
                }
                if write_masked_frame(&mut *lock(&local_writer), packet.opcode, &packet.data)
                    .is_err()
                {
                    local_channel.close();
                    break;
                }
            }
        });
    let Ok(write_worker) = write_worker else {
        return;
    };
    let mut reader = FrameReader::new(stream);
    reader.max_message = MAX_MESSAGE;
    let mut opcode = None;
    let mut fragments = Vec::new();
    while let ReadOutcome::Frame(frame) = reader.read_frame(None, None, &channel.closed) {
        match frame.opcode {
            OP_CLOSE => {
                let _ = write_masked_frame(&mut *lock(&writer), OP_CLOSE, &frame.payload);
                break;
            }
            OP_PING => {
                if write_masked_frame(&mut *lock(&writer), OP_PONG, &frame.payload).is_err() {
                    break;
                }
            }
            OP_PONG => {}
            OP_TEXT | OP_BINARY | OP_CONTINUATION => {
                if frame.opcode == OP_CONTINUATION {
                    if opcode.is_none() {
                        break;
                    }
                } else {
                    if opcode.is_some() {
                        break;
                    }
                    if frame.fin {
                        if publish(state, channel, id, frame.opcode, frame.payload).is_err() {
                            break;
                        }
                        continue;
                    }
                    opcode = Some(frame.opcode);
                }
                if fragments.len().saturating_add(frame.payload.len()) > MAX_MESSAGE {
                    break;
                }
                fragments.extend_from_slice(&frame.payload);
                if frame.fin {
                    let Some(kind) = opcode.take() else { break };
                    let complete = std::mem::take(&mut fragments);
                    if publish(state, channel, id, kind, complete).is_err() {
                        break;
                    }
                }
            }
            _ => break,
        }
    }
    channel.close();
    let _ = write_worker.join();
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used, clippy::panic)]
mod tests {
    use super::*;

    #[test]
    fn validates_local_ticket_paths_and_binary_envelopes() {
        assert!(valid_path("/ws?ticket=abc&desktopInternal=1"));
        for path in [
            "/ws",
            "/ws?",
            "/other?ticket=x",
            "/ws?x\r\nInjected: x",
            "/ws?x#fragment",
            "/ws?x y",
        ] {
            assert!(!valid_path(path));
        }
        assert!(!valid_path(&format!("/ws?{}", "x".repeat(MAX_PATH_BYTES))));
        assert!(valid_id(&"x".repeat(128)));
        assert!(!valid_id(&"x".repeat(129)));
        assert_eq!(
            decode_binary(&[1, 0, 1, b'a', 0, 255]),
            Some(("a", &[0, 255][..]))
        );
        assert!(decode_binary(&[1, 0, 1, 255]).is_none());
        assert!(decode_binary(&[2, 0, 1, b'a']).is_none());
    }

    fn read_client_frame(stream: &mut TcpStream) -> (u8, Vec<u8>) {
        let mut head = [0; 2];
        stream.read_exact(&mut head).unwrap();
        assert_ne!(head[1] & 0x80, 0);
        let len = match head[1] & 0x7f {
            126 => {
                let mut extended = [0; 2];
                stream.read_exact(&mut extended).unwrap();
                usize::from(u16::from_be_bytes(extended))
            }
            127 => panic!("unexpected large test frame"),
            n => usize::from(n),
        };
        let mut mask = [0; 4];
        stream.read_exact(&mut mask).unwrap();
        let mut data = vec![0; len];
        stream.read_exact(&mut data).unwrap();
        for (index, byte) in data.iter_mut().enumerate() {
            *byte ^= mask[index % 4];
        }
        (head[0] & 0x0f, data)
    }

    #[test]
    fn local_channel_preserves_binary_and_answers_ping() {
        let local = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let target = local.local_addr().unwrap();
        let control = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let control_client = TcpStream::connect(control.local_addr().unwrap()).unwrap();
        let (mut control_peer, _) = control.accept().unwrap();
        control_peer
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        let local_worker = thread::spawn(move || {
            let (mut socket, _) = local.accept().unwrap();
            socket
                .set_read_timeout(Some(Duration::from_secs(5)))
                .unwrap();
            let mut head = Vec::new();
            while !head.ends_with(b"\r\n\r\n") {
                let mut byte = [0];
                socket.read_exact(&mut byte).unwrap();
                head.push(byte[0]);
            }
            let head = String::from_utf8(head).unwrap();
            assert!(head.starts_with("GET /ws?ticket=abc HTTP/1.1\r\n"));
            assert!(head.contains("X-Poracode-Relay-Request: secret-hop\r\n"));
            assert!(!head.to_ascii_lowercase().contains("cookie:"));
            let key = head
                .lines()
                .find_map(|line| line.strip_prefix("Sec-WebSocket-Key: "))
                .unwrap();
            write!(socket, "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: {}\r\n\r\n", compute_accept(key)).unwrap();
            socket
                .write_all(&[0x02, 2, 0, 255, 0x89, 1, b'x', 0x80, 2, 1, 2])
                .unwrap();
            let first = read_client_frame(&mut socket);
            let second = read_client_frame(&mut socket);
            assert!([&first, &second].contains(&&(OP_PONG, vec![b'x'])));
            assert!([&first, &second].contains(&&(OP_TEXT, b"hello".to_vec())));
        });
        let writer = Arc::new(Mutex::new(RelayTransport::Plain(control_client)));
        let events = Events::new(
            EventTarget {
                target,
                tls: None,
                hop: "secret-hop".to_owned(),
                forward_registry: None,
            },
            writer,
        )
        .unwrap();
        events.frame(&json!({"t":"ws-open","id":"channel","path":"/ws?ticket=abc"}));
        events.frame(&json!({"t":"ws-data","id":"channel","data":"hello"}));
        let (opcode, data) = read_client_frame(&mut control_peer);
        assert_eq!(opcode, OP_BINARY);
        assert_eq!(decode_binary(&data), Some(("channel", &[0, 255, 1, 2][..])));
        local_worker.join().unwrap();
        events.close();
    }

    /// The first frame of a link that carried large ones.
    fn read_client_frame_of_any_size(stream: &mut TcpStream) -> (u8, Vec<u8>) {
        let mut head = [0; 2];
        stream.read_exact(&mut head).unwrap();
        let len = match head[1] & 0x7f {
            126 => {
                let mut extended = [0; 2];
                stream.read_exact(&mut extended).unwrap();
                u64::from(u16::from_be_bytes(extended))
            }
            127 => {
                let mut extended = [0; 8];
                stream.read_exact(&mut extended).unwrap();
                u64::from_be_bytes(extended)
            }
            n => u64::from(n),
        };
        let mut mask = [0; 4];
        stream.read_exact(&mut mask).unwrap();
        let mut data = vec![0; usize::try_from(len).unwrap()];
        stream.read_exact(&mut data).unwrap();
        for (index, byte) in data.iter_mut().enumerate() {
            *byte ^= mask[index % 4];
        }
        (head[0] & 0x0f, data)
    }

    #[test]
    fn replaced_channel_cannot_publish_or_close_new_channel() {
        let control = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let target = control.local_addr().unwrap();
        let control_client = TcpStream::connect(target).unwrap();
        let (mut peer, _) = control.accept().unwrap();
        peer.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
        let events = Events::new(
            EventTarget {
                target,
                tls: None,
                hop: "hop".to_owned(),
                forward_registry: None,
            },
            Arc::new(Mutex::new(RelayTransport::Plain(control_client))),
        )
        .unwrap();
        let make_channel = || Arc::new(Channel::new(None));
        let old = make_channel();
        let new = make_channel();
        lock(&events.0.channels).insert("channel".to_owned(), Arc::clone(&new));
        assert!(publish(&events.0, &old, "channel", OP_TEXT, b"stale".to_vec()).is_err());
        events.0.close_channel("channel", &old);
        publish(&events.0, &new, "channel", OP_TEXT, b"current".to_vec()).unwrap();
        let (opcode, data) = read_client_frame(&mut peer);
        assert_eq!(opcode, OP_TEXT);
        let value: Value = serde_json::from_slice(&data).unwrap();
        assert_eq!(
            value,
            json!({"t":"ws-data","id":"channel","data":"current"})
        );
        events.close();
    }

    #[test]
    fn a_slow_link_skips_stream_frames_and_keeps_the_channel() {
        let control = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let target = control.local_addr().unwrap();
        let control_client = TcpStream::connect(target).unwrap();
        let (mut peer, _) = control.accept().unwrap();
        peer.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
        let writer = Arc::new(Mutex::new(RelayTransport::Plain(control_client)));
        let events = Events::new(
            EventTarget {
                target,
                tls: None,
                hop: "hop".to_owned(),
                forward_registry: None,
            },
            Arc::clone(&writer),
        )
        .unwrap();
        let channel = Arc::new(Channel {
            event_stream: true,
            ..Channel::new(None)
        });
        lock(&events.0.channels).insert("channel".to_owned(), Arc::clone(&channel));
        let send = |frame: Value| {
            publish(
                &events.0,
                &channel,
                "channel",
                OP_TEXT,
                frame.to_string().into_bytes(),
            )
        };
        // The link is busy with another write.
        let stalled = lock(&writer);
        let picture = "x".repeat(100_000);
        for _ in 0..200 {
            send(json!({"type": "browser-frame", "data": picture})).unwrap();
        }
        for _ in 0..1_000 {
            send(json!({"type": "terminal-output", "data": "line"})).unwrap();
        }
        assert!(lock(&events.0.outbound).bytes <= DROPPABLE_BACKLOG + 200_000);
        // What cannot be skipped still queues, however small and numerous.
        let queued = lock(&events.0.outbound).queue.len();
        for seq in 0..1_000 {
            send(json!({"type": "terminal-output", "data": "line", "cursorSync": {"seq": seq}}))
                .unwrap();
        }
        assert_eq!(lock(&events.0.outbound).queue.len(), queued + 1_000);
        // Past the byte limit the channel closes, and the link survives it.
        let large = "y".repeat(MAX_CHANNEL_QUEUED);
        let full = (0..3).find_map(|_| send(json!({"type": "state", "data": large})).err());
        assert_eq!(
            full.map(|error| error.kind()),
            Some(io::ErrorKind::WouldBlock)
        );
        {
            let mut outbound = lock(&events.0.outbound);
            while outbound.queue.len() < MAX_OUTBOUND_MESSAGES {
                outbound.queue.push_back(OutboundMessage {
                    id: "gone".to_owned(),
                    channel: Arc::new(Channel::new(None)),
                    data: None,
                });
            }
        }
        events.0.close_channel("channel", &channel);
        assert!(!lock(&events.0.outbound).stopped);
        drop(stalled);
        let (opcode, data) = read_client_frame_of_any_size(&mut peer);
        assert_eq!(opcode, OP_TEXT);
        assert!(data.starts_with(b"{"));
        events.close();
    }

    #[test]
    fn only_replaceable_stream_frames_are_droppable() {
        assert!(droppable(br#"{"type":"browser-frame","data":""}"#));
        assert!(droppable(br#"{"data":"a","type":"terminal-output"}"#));
        for kept in [
            &br#"{"type":"terminal-output","cursorSync":{"seq":1}}"#[..],
            br#"{"type":"thread-state","data":"browser-frame"}"#,
            br#"{"data":{"type":"browser-frame"}}"#,
            b"not json",
        ] {
            assert!(!droppable(kept));
        }
    }
}
