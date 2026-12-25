use std::io::BufRead as _;
use std::net::TcpListener;

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;

use super::*;

const WAIT: Duration = Duration::from_secs(5);
const KEY: &str = "dGhlIHNhbXBsZSBub25jZQ==";

fn pair() -> (TcpStream, TcpStream) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let left = TcpStream::connect(listener.local_addr().unwrap()).unwrap();
    let right = listener.accept().unwrap().0;
    left.set_read_timeout(Some(WAIT)).unwrap();
    (left, right)
}

/// Reads the request head and returns its lines.
fn head(reader: &mut BufReader<TcpStream>) -> Vec<String> {
    let mut lines = Vec::new();
    loop {
        let mut line = String::new();
        reader.read_line(&mut line).unwrap();
        if line.trim().is_empty() {
            return lines;
        }
        lines.push(line.trim().to_owned());
    }
}

struct Client(BufReader<TcpStream>);

impl Client {
    fn next(&mut self) -> Option<(u8, Vec<u8>)> {
        crate::device_hub::read_server_frame(&mut self.0, Instant::now() + WAIT, 1 << 22)
            .ok()
            .map(|(_, opcode, data)| (opcode, data))
    }

    fn send(&mut self, value: &Value) {
        crate::device_hub::write_client_frame(
            self.0.get_mut(),
            1,
            value.to_string().as_bytes(),
            Instant::now() + WAIT,
        )
        .unwrap();
    }

    fn credit(&mut self, bytes: usize, packets: usize) {
        self.send(&json!({
            "type":"device-preview-credit","version":1,"bytes":bytes,"packets":packets,
        }));
    }

    fn epoch(&mut self) -> String {
        let (opcode, data) = self.next().unwrap();
        assert_eq!(opcode, 1);
        let value: Value = serde_json::from_slice(&data).unwrap();
        assert_eq!(value["type"], "device-preview-geometry");
        value["epoch"].as_str().unwrap().to_owned()
    }

    fn input(&mut self, epoch: &str, tag: u8, value: &Value) {
        let mut packet = vec![tag];
        packet.extend_from_slice(value.to_string().as_bytes());
        self.send(&json!({
            "version":1,"epoch":epoch,"binary":true,"data":STANDARD.encode(packet),
        }));
    }
}

/// Runs one relay between a scripted hub and a scripted client.
fn relay(
    video: bool,
    hub: impl FnOnce(BufReader<TcpStream>) + Send,
    client: impl FnOnce(&mut Client),
) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    let (near, far) = pair();
    std::thread::scope(|scope| {
        scope.spawn(move || {
            let stream = listener.accept().unwrap().0;
            stream.set_read_timeout(Some(WAIT)).unwrap();
            hub(BufReader::new(stream));
        });
        scope.spawn(move || {
            let upstream = Upstream {
                origin: &origin,
                token: "hub-token",
                udid: "UDID",
            };
            let serve = if video { serve_video } else { serve_input };
            serve(
                upstream,
                Connection::Plain(far),
                Vec::new(),
                KEY,
                &AtomicBool::new(false),
                &|| Some(WAIT),
            );
        });
        let mut near = Client(BufReader::new(near));
        client(&mut near);
        let _ = near.0.get_ref().shutdown(Shutdown::Both);
    });
}

fn hub_frame(stream: &mut BufReader<TcpStream>, data: &[u8]) {
    stream.get_mut().write_all(&client_frame(2, data)).unwrap();
}

fn accept_socket(hub: &mut BufReader<TcpStream>) {
    let lines = head(hub);
    assert_eq!(
        lines[0],
        "GET /vendor/serve-sim/helper/ws?device=UDID HTTP/1.1"
    );
    assert!(lines.contains(&"Authorization: Bearer hub-token".to_owned()));
    let key = lines
        .iter()
        .find_map(|line| line.strip_prefix("Sec-WebSocket-Key: "))
        .unwrap();
    hub.get_mut().write_all(handshake(key).as_bytes()).unwrap();
}

/// The next message the hub receives; None once the relay closed.
fn hub_input(hub: &mut BufReader<TcpStream>, buffer: &mut Vec<u8>) -> Option<(u8, Vec<u8>)> {
    loop {
        if let Some((_, opcode, data)) = next_frame(buffer).unwrap() {
            return Some((opcode, data));
        }
        let mut chunk = [0; 1024];
        match hub.read(&mut chunk) {
            Ok(count) if count > 0 => buffer.extend_from_slice(&chunk[..count]),
            _ => return None,
        }
    }
}

fn envelope(tag: u8, size: usize) -> Vec<u8> {
    let mut bytes = u32::try_from(size).unwrap().to_be_bytes().to_vec();
    bytes.push(tag);
    bytes.resize(4 + size, 7);
    bytes
}

#[test]
fn a_fold_starts_a_new_epoch_after_letting_go_of_the_old_surface() {
    let config = |width: u32, id: u32| {
        let mut bytes = vec![0x82];
        bytes.extend_from_slice(
            json!({"width":width,"height":20,"screenId":id,"private":"x"})
                .to_string()
                .as_bytes(),
        );
        bytes
    };
    relay(
        false,
        move |mut hub| {
            let mut buffer = Vec::new();
            accept_socket(&mut hub);
            // Before its first frame the helper reports no screen.
            hub_frame(&mut hub, b"\x82{\"width\":0,\"height\":0}");
            hub_frame(&mut hub, &config(10, 1));
            let touch = b"\x03{\"type\":\"begin\",\"x\":0.5,\"y\":0.25}".to_vec();
            assert_eq!(hub_input(&mut hub, &mut buffer), Some((2, touch)));
            hub_frame(&mut hub, &config(30, 3));
            let release = b"\x03{\"type\":\"end\",\"x\":0.5,\"y\":0.25}".to_vec();
            assert_eq!(hub_input(&mut hub, &mut buffer), Some((2, release)));
            let key = b"\x06{\"type\":\"down\",\"usage\":4}".to_vec();
            assert_eq!(hub_input(&mut hub, &mut buffer), Some((2, key)));
            // The client leaves with the key still pressed.
            let key = b"\x06{\"type\":\"up\",\"usage\":4}".to_vec();
            assert_eq!(hub_input(&mut hub, &mut buffer), Some((2, key)));
            assert_eq!(hub_input(&mut hub, &mut buffer), Some((8, Vec::new())));
        },
        |client| {
            let lines = head(&mut client.0);
            assert!(lines[0].starts_with("HTTP/1.1 101"));
            let first = client.epoch();
            client.credit(1 << 20, 32);
            let (opcode, data) = client.next().unwrap();
            assert_eq!((opcode, data[0]), (2, 0x82));
            let seen: Value = serde_json::from_slice(&data[1..]).unwrap();
            assert_eq!(seen, json!({"width":10,"height":20,"screenId":1}));
            client.input(&first, 3, &json!({"type":"begin","x":0.5,"y":0.25}));
            let second = client.epoch();
            assert_ne!(first, second);
            assert_eq!(client.next().unwrap().1[0], 0x82);
            client.input(&second, 6, &json!({"type":"down","usage":4}));
            client.credit(1, 1);
            // Gives the key time to reach the hub before this side closes.
            std::thread::sleep(Duration::from_millis(100));
        },
    );
}

#[test]
fn stale_input_and_unknown_hub_messages_end_the_socket() {
    relay(
        false,
        |mut hub| {
            accept_socket(&mut hub);
            hub_frame(&mut hub, b"\x82{\"width\":10,\"height\":20}");
            let mut buffer = Vec::new();
            assert_eq!(hub_input(&mut hub, &mut buffer), Some((8, Vec::new())));
        },
        |client| {
            head(&mut client.0);
            client.epoch();
            client.credit(1 << 20, 32);
            client.next().unwrap();
            client.input(&Uuid::new_v4().to_string(), 4, &json!({"button":"home"}));
            assert!(client.next().is_none());
        },
    );
    // The unknown message closes the socket, so the client writes before it.
    let (granted, waits) = std::sync::mpsc::channel::<()>();
    relay(
        false,
        move |mut hub| {
            accept_socket(&mut hub);
            waits.recv().unwrap();
            hub_frame(&mut hub, b"\x90diagnostic");
            let mut buffer = Vec::new();
            assert_eq!(hub_input(&mut hub, &mut buffer), Some((8, Vec::new())));
        },
        |client| {
            head(&mut client.0);
            client.epoch();
            client.credit(1 << 20, 32);
            granted.send(()).unwrap();
            assert!(client.next().is_none());
        },
    );
}

#[test]
fn video_waits_for_credit_and_passes_bytes_unchanged() {
    let stream = [envelope(1, 40), envelope(3, 100)].concat();
    let sent = stream.clone();
    let (granted, waits) = std::sync::mpsc::channel::<()>();
    relay(
        true,
        move |mut hub| {
            let lines = head(&mut hub);
            assert_eq!(
                lines[0],
                "GET /vendor/serve-sim/helper/UDID/stream.avcc HTTP/1.0"
            );
            assert!(lines.contains(&"Authorization: Bearer hub-token".to_owned()));
            let hub = hub.get_mut();
            hub.write_all(b"HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n")
                .unwrap();
            hub.write_all(&sent[..44]).unwrap();
            waits.recv().unwrap();
            hub.write_all(&sent[44..]).unwrap();
        },
        |client| {
            head(&mut client.0);
            let socket = client.0.get_ref().try_clone_private().unwrap();
            socket
                .set_read_timeout(Some(Duration::from_millis(200)))
                .unwrap();
            assert!(client.0.fill_buf().is_err(), "sent without credit");
            socket.set_read_timeout(Some(WAIT)).unwrap();
            client.credit(1 << 20, 32);
            assert_eq!(client.next().unwrap(), (2, stream[..44].to_vec()));
            granted.send(()).unwrap();
            assert_eq!(client.next().unwrap(), (2, stream[44..].to_vec()));
            assert!(client.next().is_none());
        },
    );
}

#[test]
fn a_hub_without_a_stream_is_unavailable() {
    for reply in [
        "HTTP/1.1 404 Not Found\r\n\r\n",
        "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n",
    ] {
        relay(
            true,
            |mut hub| {
                head(&mut hub);
                hub.get_mut().write_all(reply.as_bytes()).unwrap();
            },
            |client| assert!(head(&mut client.0)[0].contains("503")),
        );
    }
}

#[test]
fn envelopes_are_checked_across_any_split() {
    let stream = [envelope(1, 1), envelope(4, 300), envelope(2, 9)].concat();
    for size in [1, 3, 7, stream.len()] {
        let mut envelopes = Envelopes::default();
        assert!(stream.chunks(size).all(|chunk| envelopes.follow(chunk)));
        assert_eq!(envelopes.remaining, 0);
    }
    assert!(!Envelopes::default().follow(&envelope(5, 10)));
    assert!(!Envelopes::default().follow(&[0, 0, 0, 0]));
    assert!(!Envelopes::default().follow(&(MAX_ENVELOPE + 1).to_be_bytes()));
}
