//! A local stand-in for a source host's REST API.

#![allow(clippy::unwrap_used, clippy::expect_used)]

use std::collections::VecDeque;
use std::io::{Read, Write};
use std::net::TcpListener;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;

use serde_json::Value;

#[derive(Clone, Debug)]
pub(in crate::native_supervisor) struct RecordedRequest {
    pub(in crate::native_supervisor) method: String,
    pub(in crate::native_supervisor) target: String,
    /// The request line and headers, lowercased.
    pub(in crate::native_supervisor) head: String,
    pub(in crate::native_supervisor) body: String,
}

/// One answer. `{base}` in a header value stands for the server's own URL.
pub(in crate::native_supervisor) struct MockReply {
    status: u16,
    headers: Vec<(&'static str, String)>,
    body: Vec<u8>,
}

impl MockReply {
    pub(in crate::native_supervisor) fn json(status: u16, body: &Value) -> Self {
        Self {
            status,
            headers: Vec::new(),
            body: serde_json::to_vec(body).unwrap(),
        }
    }

    pub(in crate::native_supervisor) fn text(status: u16, body: &str) -> Self {
        Self {
            status,
            headers: Vec::new(),
            body: body.as_bytes().to_vec(),
        }
    }

    pub(in crate::native_supervisor) fn header(mut self, name: &'static str, value: &str) -> Self {
        self.headers.push((name, value.to_owned()));
        self
    }
}

/// Answers one request per connection.
pub(in crate::native_supervisor) struct MockHttpServer {
    pub(in crate::native_supervisor) base_url: String,
    addr: std::net::SocketAddr,
    stop: Arc<AtomicBool>,
    recorded: Arc<Mutex<Vec<RecordedRequest>>>,
    handle: Option<thread::JoinHandle<()>>,
}

impl MockHttpServer {
    pub(in crate::native_supervisor) fn start(responses: Vec<(u16, Value)>) -> Self {
        Self::start_replies(
            responses
                .iter()
                .map(|(status, body)| MockReply::json(*status, body))
                .collect(),
        )
    }

    pub(in crate::native_supervisor) fn start_replies(replies: Vec<MockReply>) -> Self {
        let mut queue: VecDeque<MockReply> = replies.into_iter().collect();
        Self::start_routed(move |_| queue.pop_front())
    }

    /// Answers each request by what it asks for, for reads that run at once.
    /// `None` closes the connection.
    pub(in crate::native_supervisor) fn start_routed(
        mut answer: impl FnMut(&RecordedRequest) -> Option<MockReply> + Send + 'static,
    ) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind mock server");
        let addr = listener.local_addr().expect("addr");
        let base_url = format!("http://{addr}");
        let stop = Arc::new(AtomicBool::new(false));
        let stop_clone = Arc::clone(&stop);
        let recorded = Arc::new(Mutex::new(Vec::new()));
        let recorded_clone = Arc::clone(&recorded);
        let base = base_url.clone();

        let handle = thread::spawn(move || {
            loop {
                let Ok((mut stream, _)) = listener.accept() else {
                    break;
                };
                if stop_clone.load(Ordering::Acquire) {
                    break;
                }
                let mut buf = Vec::new();
                let mut tmp = [0_u8; 4096];
                let mut header_end = None;
                let mut content_length = 0usize;
                loop {
                    let n = stream.read(&mut tmp).expect("read");
                    if n == 0 {
                        break;
                    }
                    buf.extend_from_slice(&tmp[..n]);
                    if header_end.is_none()
                        && let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n")
                    {
                        let end = pos + 4;
                        header_end = Some(end);
                        let head_str = String::from_utf8_lossy(&buf[..end]);
                        for line in head_str.lines() {
                            if let Some((k, v)) = line.split_once(':')
                                && k.eq_ignore_ascii_case("content-length")
                            {
                                content_length = v.trim().parse().unwrap_or(0);
                            }
                        }
                    }
                    if let Some(end) = header_end
                        && buf.len() >= end + content_length
                    {
                        break;
                    }
                }
                let end = header_end.unwrap_or(buf.len());
                let head = String::from_utf8_lossy(&buf[..end]).into_owned();
                // Closing with a chunked body unread would reset the connection.
                assert!(!head.to_ascii_lowercase().contains("transfer-encoding"));
                let first_line = head.lines().next().unwrap_or("");
                let mut parts = first_line.split_whitespace();
                let method = parts.next().unwrap_or("").to_owned();
                let target = parts.next().unwrap_or("").to_owned();
                let body = String::from_utf8_lossy(&buf[end..buf.len().min(end + content_length)])
                    .into_owned();
                let request = RecordedRequest {
                    method,
                    target,
                    head: head.to_ascii_lowercase(),
                    body,
                };
                recorded_clone.lock().unwrap().push(request.clone());
                let Some(reply) = answer(&request) else {
                    continue;
                };

                let mut resp = format!(
                    "HTTP/1.1 {} OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n",
                    reply.status,
                    reply.body.len()
                );
                for (name, value) in &reply.headers {
                    resp.push_str(&format!("{name}: {}\r\n", value.replace("{base}", &base)));
                }
                resp.push_str("\r\n");
                stream.write_all(resp.as_bytes()).unwrap();
                stream.write_all(&reply.body).unwrap();
                let _ = stream.flush();
                let _ = stream.shutdown(std::net::Shutdown::Write);
            }
        });

        Self {
            base_url,
            addr,
            stop,
            recorded,
            handle: Some(handle),
        }
    }

    pub(in crate::native_supervisor) fn requests(&self) -> Vec<RecordedRequest> {
        self.recorded.lock().unwrap().clone()
    }
}

impl Drop for MockHttpServer {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Release);
        let _ = std::net::TcpStream::connect(self.addr);
        if let Some(handle) = self.handle.take() {
            let _ = handle.join();
        }
    }
}
