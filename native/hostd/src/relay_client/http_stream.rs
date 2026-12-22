use std::collections::{BTreeMap, HashMap};
use std::io;
use std::net::{Shutdown, TcpStream};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;

use serde_json::json;

use super::{
    RelayRequest, RelayTransport, RequestHandler, StreamHandler, lock, request_error_frame,
    response_frame, write_text,
};

const MAX_REQUESTS: usize = 32;
const MAX_BODY: usize = 64 * 1024 * 1024;
const CHUNK: usize = 16 * 1024;

/// A response stream on the negotiated relay control link.
pub trait RelayStream {
    fn register_socket(&mut self, socket: TcpStream) -> io::Result<()>;
    fn open(
        &mut self,
        status: u16,
        headers: &BTreeMap<String, String>,
        set_cookies: &[String],
    ) -> io::Result<()>;
    fn chunk(&mut self, bytes: &[u8]) -> io::Result<()>;
}

#[derive(Default)]
struct Control {
    cancelled: AtomicBool,
    socket: Mutex<Option<TcpStream>>,
}

impl Control {
    fn cancel(&self) {
        let socket = lock(&self.socket);
        self.cancelled.store(true, Ordering::SeqCst);
        if let Some(socket) = socket.as_ref() {
            let _ = socket.shutdown(Shutdown::Both);
        }
    }

    fn check(&self) -> io::Result<()> {
        if self.cancelled.load(Ordering::SeqCst) {
            Err(io::ErrorKind::Interrupted.into())
        } else {
            Ok(())
        }
    }
}

fn write_active(
    writer: &Arc<Mutex<RelayTransport>>,
    control: &Control,
    frame: &serde_json::Value,
) -> io::Result<()> {
    let text = serde_json::to_string(frame).map_err(io::Error::other)?;
    let mut stream = lock(writer);
    // Cancellation may arrive while another request owns the control writer.
    control.check()?;
    let result = super::write_masked_frame(&mut *stream, super::OP_TEXT, text.as_bytes());
    if result.is_err() {
        let _ = stream.shutdown(Shutdown::Both);
    }
    result
}

struct Sender {
    id: String,
    writer: Arc<Mutex<RelayTransport>>,
    control: Arc<Control>,
    opened: bool,
    length: usize,
}

impl RelayStream for Sender {
    fn register_socket(&mut self, socket: TcpStream) -> io::Result<()> {
        let mut slot = lock(&self.control.socket);
        self.control.check()?;
        *slot = Some(socket);
        Ok(())
    }

    fn open(
        &mut self,
        status: u16,
        headers: &BTreeMap<String, String>,
        set_cookies: &[String],
    ) -> io::Result<()> {
        self.control.check()?;
        if self.opened || !(200..=599).contains(&status) {
            return Err(io::ErrorKind::InvalidData.into());
        }
        let mut frame = json!({"t":"res-open", "id":self.id, "status":status, "headers":headers});
        if !set_cookies.is_empty() {
            frame["setCookies"] = json!(set_cookies);
        }
        write_active(&self.writer, &self.control, &frame)?;
        self.opened = true;
        Ok(())
    }

    fn chunk(&mut self, bytes: &[u8]) -> io::Result<()> {
        if !self.opened {
            return Err(io::ErrorKind::InvalidData.into());
        }
        self.length = self
            .length
            .checked_add(bytes.len())
            .filter(|n| *n <= MAX_BODY)
            .ok_or(io::ErrorKind::InvalidData)?;
        for chunk in bytes.chunks(CHUNK) {
            self.control.check()?;
            write_active(
                &self.writer,
                &self.control,
                &json!({"t":"res-chunk", "id":self.id, "body":super::base64_encode(chunk)}),
            )?;
        }
        Ok(())
    }
}

#[derive(Clone, Default)]
pub(super) struct Requests(Arc<Mutex<HashMap<String, Arc<Control>>>>);

struct ActiveRequest {
    requests: Requests,
    id: String,
}

impl Drop for ActiveRequest {
    fn drop(&mut self) {
        lock(&self.requests.0).remove(&self.id);
    }
}

impl Requests {
    pub(super) fn cancel(&self, id: &str) {
        if let Some(control) = lock(&self.0).get(id) {
            control.cancel();
        }
    }

    pub(super) fn cancel_all(&self) {
        for control in lock(&self.0).values() {
            control.cancel();
        }
    }

    pub(super) fn start(
        &self,
        writer: &Arc<Mutex<RelayTransport>>,
        handler: &Arc<RequestHandler>,
        stream_handler: Option<&Arc<StreamHandler>>,
        streaming: bool,
        request: RelayRequest,
    ) {
        let id = request.id.clone();
        let control = Arc::new(Control::default());
        {
            let mut active = lock(&self.0);
            if active.contains_key(&id) {
                return;
            }
            if active.len() >= MAX_REQUESTS {
                drop(active);
                let _ = write_text(writer, &request_error_frame(&id, "too many requests"));
                return;
            }
            active.insert(id.clone(), Arc::clone(&control));
        }
        let requests = self.clone();
        let writer = Arc::clone(writer);
        let handler = Arc::clone(handler);
        let stream_handler = stream_handler.cloned();
        let worker_id = id.clone();
        let worker_writer = Arc::clone(&writer);
        let result = thread::Builder::new()
            .name("relay-http-request".into())
            .spawn(move || {
                let _active = ActiveRequest {
                    requests,
                    id: worker_id.clone(),
                };
                if control.check().is_err() {
                    return;
                }
                let mut sender = Sender {
                    id: worker_id.clone(),
                    writer: worker_writer,
                    control: Arc::clone(&control),
                    opened: false,
                    length: 0,
                };
                if streaming && let Some(stream_handler) = stream_handler {
                    let result = stream_handler(request, &mut sender);
                    if control.check().is_ok() {
                        let frame = if sender.opened {
                            if result.is_ok() {
                                json!({"t":"res-end", "id":worker_id})
                            } else {
                                json!({"t":"res-end", "id":worker_id, "error":"forward failed"})
                            }
                        } else {
                            request_error_frame(&worker_id, "forward failed")
                        };
                        let _ = write_active(&sender.writer, &control, &frame);
                    }
                } else {
                    let response = handler(request, &mut sender);
                    if control.check().is_ok() {
                        let frame = if (100..=599).contains(&response.status)
                            && response.body.len() <= MAX_BODY
                        {
                            response_frame(&worker_id, &response)
                        } else {
                            request_error_frame(&worker_id, "invalid or oversized response")
                        };
                        drop(response);
                        let _ = write_active(&sender.writer, &control, &frame);
                    }
                }
            });
        if result.is_err() {
            lock(&self.0).remove(&id);
            let _ = write_text(&writer, &request_error_frame(&id, "request unavailable"));
        }
    }
}

#[cfg(test)]
#[allow(clippy::expect_used)]
mod tests {
    use super::*;
    use crate::socket::PrivateClone as _;

    #[test]
    fn cancellation_closes_registered_socket_and_rejects_late_registration() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("listener");
        let socket = TcpStream::connect(listener.local_addr().expect("address")).expect("connect");
        let (peer, _) = listener.accept().expect("accept");
        let control = Control::default();
        *lock(&control.socket) = Some(socket);
        control.cancel();
        assert!(control.check().is_err());
        assert_eq!(
            std::io::Read::read(&mut &peer, &mut [0u8; 1]).expect("read"),
            0
        );
    }

    #[test]
    fn cancelled_request_rejects_late_socket_registration() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("listener");
        let socket = TcpStream::connect(listener.local_addr().expect("address")).expect("connect");
        let (_peer, _) = listener.accept().expect("accept");
        let control = Arc::new(Control::default());
        control.cancel();
        let writer = Arc::new(Mutex::new(RelayTransport::Plain(
            socket.try_clone_private().expect("clone"),
        )));
        let mut sender = Sender {
            id: "r1".into(),
            writer,
            control: Arc::clone(&control),
            opened: false,
            length: 0,
        };
        assert!(sender.register_socket(socket).is_err());
        assert!(lock(&control.socket).is_none());
    }

    #[test]
    fn cancellation_while_waiting_for_writer_suppresses_response() {
        use std::io::Read;
        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("listener");
        let socket = TcpStream::connect(listener.local_addr().expect("address")).expect("connect");
        let (mut peer, _) = listener.accept().expect("accept");
        peer.set_nonblocking(true).expect("nonblocking");
        let writer = Arc::new(Mutex::new(RelayTransport::Plain(socket)));
        let control = Arc::new(Control::default());
        let held = lock(&writer);
        let worker_writer = Arc::clone(&writer);
        let worker_control = Arc::clone(&control);
        let worker = thread::spawn(move || {
            write_active(&worker_writer, &worker_control, &json!({"t":"res"}))
        });
        control.cancel();
        drop(held);
        assert!(worker.join().expect("worker").is_err());
        assert_eq!(
            peer.read(&mut [0]).expect_err("no response").kind(),
            io::ErrorKind::WouldBlock
        );
    }

    #[test]
    fn failed_control_write_shuts_down_both_directions() {
        use std::io::Read;
        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("listener");
        let socket = TcpStream::connect(listener.local_addr().expect("address")).expect("connect");
        let (_peer, _) = listener.accept().expect("accept");
        let mut reader = socket.try_clone_private().expect("reader");
        reader
            .set_read_timeout(Some(std::time::Duration::from_secs(2)))
            .expect("timeout");
        socket.shutdown(Shutdown::Write).expect("close write");
        let writer = Arc::new(Mutex::new(RelayTransport::Plain(socket)));
        assert!(
            super::super::write_control_frame(&writer, super::super::OP_TEXT, b"test").is_err()
        );
        let result = reader.read(&mut [0]);
        assert!(match result {
            Ok(count) => count == 0,
            Err(error) => !matches!(
                error.kind(),
                io::ErrorKind::WouldBlock | io::ErrorKind::TimedOut
            ),
        });
    }

    #[test]
    fn stream_frames_are_chunked_and_cancel_stops_writes() {
        use std::io::Read;
        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("listener");
        let socket = TcpStream::connect(listener.local_addr().expect("address")).expect("connect");
        let (mut peer, _) = listener.accept().expect("accept");
        peer.set_read_timeout(Some(std::time::Duration::from_secs(2)))
            .expect("timeout");
        let control = Arc::new(Control::default());
        let mut sender = Sender {
            id: "r1".into(),
            writer: Arc::new(Mutex::new(RelayTransport::Plain(socket))),
            control: Arc::clone(&control),
            opened: false,
            length: 0,
        };
        sender.open(200, &BTreeMap::new(), &[]).expect("open");
        sender.chunk(b"hello").expect("chunk");
        control.cancel();
        assert!(sender.chunk(b"late").is_err());
        let mut read_frame = || {
            let mut head = [0; 2];
            peer.read_exact(&mut head).expect("head");
            assert_eq!(head[0], 0x81);
            assert!(head[1] & 0x80 != 0);
            let length = usize::from(head[1] & 0x7f);
            assert!(length < 126);
            let mut mask = [0; 4];
            peer.read_exact(&mut mask).expect("mask");
            let mut body = vec![0; length];
            peer.read_exact(&mut body).expect("body");
            for (index, byte) in body.iter_mut().enumerate() {
                *byte ^= mask[index % 4];
            }
            serde_json::from_slice::<serde_json::Value>(&body).expect("json")
        };
        assert_eq!(read_frame()["t"], "res-open");
        let chunk = read_frame();
        assert_eq!(chunk["t"], "res-chunk");
        assert_eq!(chunk["body"], "aGVsbG8=");
    }
}
