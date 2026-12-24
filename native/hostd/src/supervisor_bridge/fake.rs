//! A supervisor for tests, answering each request with a closure.

use std::io::{Read as _, Write as _};
use std::net::{TcpListener, TcpStream};
use std::sync::mpsc::{Receiver, channel};

use serde_json::{Value, json};

use super::{SupervisorBridgeAddress, SupervisorBridgeClient};

pub(crate) type SupervisorRequests = Receiver<(String, Value)>;

fn read_frame(stream: &mut TcpStream) -> Option<Value> {
    // Four length bytes and the frame kind.
    let mut header = [0; 5];
    stream.read_exact(&mut header).ok()?;
    let size = u32::from_be_bytes([header[0], header[1], header[2], header[3]]);
    let mut payload = vec![0; size as usize];
    stream.read_exact(&mut payload).ok()?;
    serde_json::from_slice(&payload).ok()
}

fn write_frame(stream: &mut TcpStream, value: &Value) {
    let limit = poracode_framing::FrameLimit::new(1_000_000);
    let frame = poracode_framing::encode_json_frame(limit, value.to_string().as_bytes())
        .expect("encode frame");
    stream.write_all(&frame).expect("write frame");
}

/// A client of a supervisor that answers with `reply`, and what it was asked.
pub(crate) fn supervisor(
    mut reply: impl FnMut(&str, &Value) -> Result<Value, &'static str> + Send + 'static,
) -> (SupervisorBridgeClient, SupervisorRequests) {
    let listener = TcpListener::bind("127.0.0.1:0").expect("bind supervisor");
    let address = listener.local_addr().expect("supervisor address");
    let (send, requests) = channel();
    std::thread::spawn(move || {
        let (mut stream, _) = listener.accept().expect("accept supervisor");
        let _hello = read_frame(&mut stream);
        write_frame(
            &mut stream,
            &json!({ "kind": "hello", "protocolVersion": 1, "role": "supervisor" }),
        );
        while let Some(request) = read_frame(&mut stream) {
            let method = request["type"].as_str().unwrap_or_default().to_owned();
            let payload = request["payload"].clone();
            let answer = match reply(&method, &payload) {
                Ok(data) => json!({ "replyTo": request["id"], "ok": true, "data": data }),
                Err(error) => json!({ "replyTo": request["id"], "ok": false, "error": error }),
            };
            let _ = send.send((method, payload));
            write_frame(&mut stream, &answer);
        }
    });
    let bridge = SupervisorBridgeClient::connect(SupervisorBridgeAddress::Tcp(address), "test")
        .expect("connect supervisor");
    (bridge, requests)
}
