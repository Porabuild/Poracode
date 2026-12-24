//! Keeps a long tool call's connection from looking dead. Agents' HTTP clients
//! give up on a response that sends nothing for minutes, so a call still
//! running after an interval starts its response and pads it with newlines,
//! which JSON allows before the value.

use std::io::{self, Write};
use std::sync::mpsc::{self, RecvTimeoutError};
use std::thread;
use std::time::Duration;

use serde_json::Value;

pub(crate) const INTERVAL: Duration = Duration::from_secs(30);

/// Whether a request body asks for a tool result, alone or in a batch.
pub(crate) fn awaits_tool_result(body: &[u8]) -> bool {
    let call = |message: &Value| message["method"] == "tools/call" && !message["id"].is_null();
    serde_json::from_slice::<Value>(body).is_ok_and(|parsed| match parsed.as_array() {
        Some(batch) => batch.iter().any(call),
        None => call(&parsed),
    })
}

/// Run `work`. Each `interval` it stays unanswered sends one newline to
/// `stream`, after the response head the first time. Also returns whether the
/// response was started, in which case only [`finish`] may end it.
pub(crate) fn hold<T>(
    stream: &mut (impl Write + Send),
    session_id: Option<&str>,
    interval: Duration,
    work: impl FnOnce() -> T,
) -> (T, bool) {
    thread::scope(|scope| {
        let (answered, waiting) = mpsc::channel::<()>();
        let ticker = scope.spawn(move || {
            let mut started = false;
            while waiting.recv_timeout(interval) == Err(RecvTimeoutError::Timeout) {
                let head = (!started).then(|| head(session_id));
                started = true;
                // A caller that has gone is not written to again.
                let sent = head
                    .map_or(Ok(()), |head| stream.write_all(head.as_bytes()))
                    .and_then(|()| chunk(stream, b"\n"));
                if sent.is_err() {
                    break;
                }
            }
            started
        });
        let value = work();
        drop(answered);
        // A ticker that died may have written part of a response.
        (value, ticker.join().unwrap_or(true))
    })
}

/// End a response [`hold`] started.
pub(crate) fn finish(stream: &mut impl Write, body: &[u8]) -> io::Result<()> {
    if !body.is_empty() {
        chunk(stream, body)?;
    }
    stream.write_all(b"0\r\n\r\n")?;
    stream.flush()
}

fn head(session_id: Option<&str>) -> String {
    let session = session_id
        .filter(|id| !id.contains(['\r', '\n']))
        .map(|id| format!("Mcp-Session-Id: {id}\r\n"))
        .unwrap_or_default();
    format!(
        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nCache-Control: no-store\r\n\
         X-Content-Type-Options: nosniff\r\nTransfer-Encoding: chunked\r\n\
         Connection: close\r\n{session}\r\n"
    )
}

fn chunk(stream: &mut impl Write, bytes: &[u8]) -> io::Result<()> {
    write!(stream, "{:x}\r\n", bytes.len())?;
    stream.write_all(bytes)?;
    stream.write_all(b"\r\n")?;
    stream.flush()
}

#[cfg(test)]
#[allow(clippy::expect_used)]
mod tests {
    use super::*;
    use serde_json::json;

    /// Reports each completed write.
    struct Wire(Vec<u8>, mpsc::Sender<()>);

    impl Write for Wire {
        fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
            self.0.extend_from_slice(bytes);
            Ok(bytes.len())
        }

        fn flush(&mut self) -> io::Result<()> {
            let _ = self.1.send(());
            Ok(())
        }
    }

    #[test]
    fn a_quick_call_leaves_the_response_to_the_caller() {
        let mut wire = Wire(Vec::new(), mpsc::channel().0);
        let (value, started) = hold(&mut wire, None, INTERVAL, || 7);
        assert_eq!((value, started), (7, false));
        assert!(wire.0.is_empty());
    }

    #[test]
    fn a_slow_call_sends_bytes_until_its_result() {
        let (flushed, flushes) = mpsc::channel();
        let mut wire = Wire(Vec::new(), flushed);
        let (_, started) = hold(
            &mut wire,
            Some("session-1"),
            Duration::from_millis(5),
            || {
                for _ in 0..2 {
                    flushes
                        .recv_timeout(Duration::from_secs(20))
                        .expect("keepalive");
                }
            },
        );
        assert!(started);
        finish(&mut wire, br#"{"id":1}"#).expect("finish");

        let text = String::from_utf8(wire.0).expect("utf8");
        let (head, body) = text.split_once("\r\n\r\n").expect("head");
        assert!(head.starts_with("HTTP/1.1 200 OK\r\n"), "{head}");
        assert!(head.contains("Transfer-Encoding: chunked"), "{head}");
        assert!(head.contains("Mcp-Session-Id: session-1"), "{head}");
        let padding = body
            .strip_suffix("8\r\n{\"id\":1}\r\n0\r\n\r\n")
            .expect("result then end");
        assert!(padding.len() >= 12, "{padding:?}");
        assert_eq!(padding.replace("1\r\n\n\r\n", ""), "");
    }

    #[test]
    fn only_a_tool_call_awaiting_a_reply_is_held() {
        let call = json!({"jsonrpc":"2.0", "id":1, "method":"tools/call"});
        for (body, held) in [
            (call.clone(), true),
            (json!([{"method":"ping", "id":2}, call]), true),
            (json!({"jsonrpc":"2.0", "method":"tools/call"}), false),
            (
                json!({"jsonrpc":"2.0", "id":1, "method":"tools/list"}),
                false,
            ),
        ] {
            assert_eq!(
                awaits_tool_result(body.to_string().as_bytes()),
                held,
                "{body}"
            );
        }
        assert!(!awaits_tool_result(b"not json"));
    }
}
