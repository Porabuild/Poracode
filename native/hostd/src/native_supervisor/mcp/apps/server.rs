//! The loopback HTTP listener the routes are served on. It never binds beyond
//! `127.0.0.1`.

use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::Arc;
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use crate::shutdown::{AcceptBackoff, IncomingSocket, IncomingSockets, ListenerStop};

const MAX_HEAD_BYTES: usize = 16 * 1024;
const MAX_BODY_BYTES: usize = 4 * 1024 * 1024;
const REQUEST_DEADLINE: Duration = Duration::from_secs(10);

pub(super) struct Request {
    pub(super) method: String,
    /// The request target, query included.
    pub(super) target: String,
    /// Names in lowercase.
    headers: Vec<(String, String)>,
    pub(super) body: Vec<u8>,
}

impl Request {
    pub(super) fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(key, _)| key == name)
            .map(|(_, value)| value.as_str())
    }
}

pub(super) struct Reply {
    pub(super) status: u16,
    pub(super) session: Option<String>,
    pub(super) body: Vec<u8>,
}

impl Reply {
    pub(super) fn status(status: u16) -> Self {
        Self {
            status,
            session: None,
            body: Vec::new(),
        }
    }
}

pub(super) type Handler = Arc<dyn Fn(&Request) -> Reply + Send + Sync>;

pub(super) struct LoopbackServer {
    pub(super) port: u16,
    stop: Arc<ListenerStop>,
    incoming: IncomingSockets,
    thread: Option<JoinHandle<()>>,
}

impl LoopbackServer {
    pub(super) fn start(handler: Handler) -> std::io::Result<Self> {
        let listener = TcpListener::bind(("127.0.0.1", 0))?;
        let port = listener.local_addr()?.port();
        let stop = ListenerStop::new(&listener)?;
        let incoming = IncomingSockets::default();
        let (accept_stop, accept_incoming) = (Arc::clone(&stop), incoming.clone());
        let thread = std::thread::Builder::new()
            .name("hostd-mcp-apps".to_owned())
            .spawn(move || {
                let mut backoff = AcceptBackoff::default();
                loop {
                    let stream = match accept_stop.accept(&listener) {
                        Ok(Some((stream, _))) => stream,
                        Ok(None) => break,
                        Err(error) => {
                            if accept_stop.wait_timeout(backoff.retry(&error, "MCP App accept")) {
                                break;
                            }
                            continue;
                        }
                    };
                    let Ok(Some(slot)) = accept_incoming.track(&stream) else {
                        continue;
                    };
                    let handler = Arc::clone(&handler);
                    if let Err(error) = std::thread::Builder::new()
                        .name("hostd-mcp-apps-conn".to_owned())
                        .spawn(move || serve(&handler, stream, &slot))
                    {
                        if accept_stop.wait_timeout(backoff.retry(&error, "MCP App worker")) {
                            break;
                        }
                    } else {
                        backoff.reset();
                    }
                }
            })?;
        Ok(Self {
            port,
            stop,
            incoming,
            thread: Some(thread),
        })
    }
}

impl Drop for LoopbackServer {
    fn drop(&mut self) {
        self.incoming.close_all();
        self.stop.trigger();
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

fn read_more(stream: &mut TcpStream, buffer: &mut Vec<u8>, deadline: Instant) -> Option<()> {
    let left = deadline.saturating_duration_since(Instant::now());
    if left.is_zero() || stream.set_read_timeout(Some(left)).is_err() {
        return None;
    }
    let mut chunk = [0u8; 4096];
    let read = stream.read(&mut chunk).ok().filter(|read| *read > 0)?;
    buffer.extend_from_slice(&chunk[..read]);
    Some(())
}

/// The request, or the status that refuses it before it is read to the end.
fn read_request(stream: &mut TcpStream) -> Option<Result<Request, u16>> {
    let deadline = Instant::now() + REQUEST_DEADLINE;
    let mut buffer = Vec::new();
    let head_end = loop {
        if let Some(end) = buffer.windows(4).position(|window| window == b"\r\n\r\n") {
            break end + 4;
        }
        if buffer.len() >= MAX_HEAD_BYTES {
            return None;
        }
        read_more(stream, &mut buffer, deadline)?;
    };
    let mut body = buffer.split_off(head_end);
    let head = String::from_utf8_lossy(&buffer).into_owned();
    let mut lines = head.lines();
    let mut request_line = lines.next()?.split_whitespace();
    let (method, target) = (request_line.next()?, request_line.next()?);
    let headers: Vec<(String, String)> = lines
        .filter_map(|line| line.split_once(':'))
        .map(|(name, value)| (name.trim().to_ascii_lowercase(), value.trim().to_owned()))
        .collect();
    let length = headers
        .iter()
        .find(|(name, _)| name == "content-length")
        .map_or(Some(0), |(_, value)| value.parse::<usize>().ok());
    let Some(length) = length.filter(|length| *length <= MAX_BODY_BYTES) else {
        return Some(Err(413));
    };
    while body.len() < length {
        read_more(stream, &mut body, deadline)?;
    }
    body.truncate(length);
    Some(Ok(Request {
        method: method.to_owned(),
        target: target.to_owned(),
        headers,
        body,
    }))
}

fn serve(handler: &Handler, mut stream: TcpStream, slot: &IncomingSocket) {
    let _ = stream.set_write_timeout(Some(REQUEST_DEADLINE));
    let Some(request) = read_request(&mut stream) else {
        return;
    };
    if slot.is_closed() {
        return;
    }
    let reply = match request {
        Ok(request) => handler(&request),
        Err(status) => Reply::status(status),
    };
    let reason = match reply.status {
        200 => "OK",
        202 => "Accepted",
        400 => "Bad Request",
        401 => "Unauthorized",
        403 => "Forbidden",
        404 => "Not Found",
        405 => "Method Not Allowed",
        413 => "Payload Too Large",
        _ => "Internal Server Error",
    };
    let mut head = format!(
        "HTTP/1.1 {} {reason}\r\nContent-Type: application/json\r\nCache-Control: no-store\r\nContent-Length: {}\r\nConnection: close\r\n",
        reply.status,
        reply.body.len()
    );
    if let Some(session) = &reply.session {
        head.push_str(&format!("mcp-session-id: {session}\r\n"));
    }
    head.push_str("\r\n");
    let _ = stream.write_all(head.as_bytes());
    let _ = stream.write_all(&reply.body);
    let _ = stream.flush();
}
