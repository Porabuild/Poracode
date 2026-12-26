#![allow(clippy::expect_used)]

use poracode_hostd::{
    auth::AuthStore,
    http::{HttpServer, ServerState},
    relay_client::RelayForwardOrigin,
    shutdown::ShutdownSignal,
};
use serde_json::{Value, json};
use std::{
    io::{BufRead, BufReader, Read, Write},
    net::{SocketAddr, TcpListener, TcpStream},
    sync::{Arc, atomic::AtomicBool},
    time::Duration,
};

fn request(
    addr: SocketAddr,
    host: &str,
    method: &str,
    path: &str,
    headers: &[(&str, &str)],
    body: &str,
) -> (u16, String, String) {
    let mut stream = TcpStream::connect_timeout(&addr, Duration::from_secs(5)).expect("connect");
    stream
        .set_read_timeout(Some(Duration::from_secs(10)))
        .expect("timeout");
    let mut raw = format!(
        "{method} {path} HTTP/1.1\r\nHost: {host}\r\nConnection: close\r\nContent-Length: {}\r\n",
        body.len()
    );
    if method == "POST" {
        raw.push_str(&format!(
            "x-poracode-protocol-version: {}\r\n",
            poracode_hostd::REMOTE_PROTOCOL_VERSION
        ));
    }
    for (name, value) in headers {
        raw.push_str(&format!("{name}: {value}\r\n"));
    }
    raw.push_str("\r\n");
    raw.push_str(body);
    stream.write_all(raw.as_bytes()).expect("write request");
    // Windows can reset the socket after the complete HTTP response. Read
    // through its framing so a truncated response still fails.
    let head = read_head(&mut stream);
    let status = head
        .lines()
        .next()
        .expect("status")
        .split_whitespace()
        .nth(1)
        .expect("status code")
        .parse()
        .expect("numeric status");
    let mut reader = BufReader::new(stream);
    let mut body = Vec::new();
    if head
        .to_ascii_lowercase()
        .contains("transfer-encoding: chunked")
    {
        loop {
            let mut line = String::new();
            reader.read_line(&mut line).expect("chunk size line");
            let size = line.strip_suffix("\r\n").expect("chunk size terminator");
            let size = usize::from_str_radix(size.split(';').next().expect("chunk size"), 16)
                .expect("valid chunk size");
            let start = body.len();
            body.resize(start + size, 0);
            reader.read_exact(&mut body[start..]).expect("chunk data");
            let mut end = [0; 2];
            reader.read_exact(&mut end).expect("chunk terminator");
            assert_eq!(&end, b"\r\n");
            if size == 0 {
                break;
            }
        }
    } else {
        let length = header(&head, "content-length").parse().expect("length");
        body.resize(length, 0);
        reader.read_exact(&mut body).expect("response body");
    }
    (
        status,
        head,
        String::from_utf8(body).expect("response UTF-8"),
    )
}

fn header<'a>(head: &'a str, name: &str) -> &'a str {
    head.lines()
        .filter_map(|line| line.split_once(':'))
        .find(|(key, _)| key.eq_ignore_ascii_case(name))
        .map(|(_, value)| value.trim())
        .expect("response header")
}

fn read_head(stream: &mut TcpStream) -> String {
    let mut bytes = Vec::new();
    while !bytes.ends_with(b"\r\n\r\n") {
        assert!(bytes.len() < 16 * 1024);
        let mut byte = [0];
        stream.read_exact(&mut byte).expect("HTTP headers");
        bytes.push(byte[0]);
    }
    String::from_utf8(bytes).expect("header UTF-8")
}

fn websocket_accept(key: &str) -> String {
    use base64::{Engine as _, engine::general_purpose::STANDARD};
    let mut message = format!("{key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11").into_bytes();
    let bits = (message.len() as u64) * 8;
    message.push(0x80);
    while message.len() % 64 != 56 {
        message.push(0);
    }
    message.extend_from_slice(&bits.to_be_bytes());
    let mut hash = [
        0x67452301u32,
        0xefcdab89,
        0x98badcfe,
        0x10325476,
        0xc3d2e1f0,
    ];
    for block in message.as_chunks::<64>().0 {
        let mut words = [0u32; 80];
        for (word, bytes) in words.iter_mut().zip(block.as_chunks::<4>().0) {
            *word = u32::from_be_bytes(*bytes);
        }
        for i in 16..80 {
            words[i] = (words[i - 3] ^ words[i - 8] ^ words[i - 14] ^ words[i - 16]).rotate_left(1);
        }
        let [mut a, mut b, mut c, mut d, mut e] = hash;
        for (i, word) in words.into_iter().enumerate() {
            let (f, k) = match i {
                0..=19 => ((b & c) | (!b & d), 0x5a827999),
                20..=39 => (b ^ c ^ d, 0x6ed9eba1),
                40..=59 => ((b & c) | (b & d) | (c & d), 0x8f1bbcdc),
                _ => (b ^ c ^ d, 0xca62c1d6),
            };
            let next = a
                .rotate_left(5)
                .wrapping_add(f)
                .wrapping_add(e)
                .wrapping_add(k)
                .wrapping_add(word);
            (a, b, c, d, e) = (next, a, b.rotate_left(30), c, d);
        }
        for (slot, word) in hash.iter_mut().zip([a, b, c, d, e]) {
            *slot = slot.wrapping_add(word);
        }
    }
    STANDARD.encode(
        hash.into_iter()
            .flat_map(u32::to_be_bytes)
            .collect::<Vec<_>>(),
    )
}

fn websocket(addr: SocketAddr, host: &str, origin: &str, cookie: &str) -> (TcpStream, String) {
    let mut stream = TcpStream::connect_timeout(&addr, Duration::from_secs(5)).expect("WS connect");
    stream
        .set_read_timeout(Some(Duration::from_secs(5)))
        .expect("WS timeout");
    let request = format!(
        "GET /socket HTTP/1.1\r\nHost: {host}\r\nOrigin: {origin}\r\nCookie: {cookie}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n"
    );
    stream.write_all(request.as_bytes()).expect("WS request");
    let head = read_head(&mut stream);
    (stream, head)
}

fn assert_closed(stream: &mut TcpStream) {
    let mut byte = [0];
    let closed = match stream.read(&mut byte) {
        Ok(0) => true,
        Err(error) => matches!(
            error.kind(),
            std::io::ErrorKind::ConnectionReset
                | std::io::ErrorKind::ConnectionAborted
                | std::io::ErrorKind::BrokenPipe
        ),
        Ok(_) => false,
    };
    assert!(closed, "expected closed socket");
}

#[test]
fn browser_forward_lifecycle_and_origin_isolation() {
    let dir = tempfile::tempdir().expect("tempdir");
    let auth = Arc::new(AuthStore::open(&dir.path().join("auth.json")));
    let (pairing, _, _) = auth.mint_pairing().expect("mint pairing");
    let grant = auth
        .exchange_pairing(&pairing, None, None)
        .expect("exchange pairing");
    let access = grant["accessToken"].as_str().expect("access token");
    let state = ServerState::new("forward-test".to_owned(), json!({}))
        .with_auth(Arc::clone(&auth))
        .with_base_dir(dir.path().to_path_buf());
    let server = Arc::new(HttpServer::bind("127.0.0.1", 0, state).expect("bind server"));
    let addr = server.local_addr().expect("server address");
    server
        .forwards()
        .expect("forward registry")
        .set_direct_origin(Some(RelayForwardOrigin {
            base_url: "https://apps.example.test".to_owned(),
            owner_id: "0123456789abcdef01234567".to_owned(),
        }))
        .expect("configure direct origin");
    let shutdown = Arc::new(AtomicBool::new(false));
    let signal = Arc::new(ShutdownSignal::new());
    let worker = {
        let server = Arc::clone(&server);
        let shutdown = Arc::clone(&shutdown);
        let signal = Arc::clone(&signal);
        std::thread::spawn(move || server.serve_with_signal(&shutdown, &signal))
    };

    let target = [
        5173, 5174, 3000, 3001, 8081, 4200, 8000, 8080, 4321, 1420, 6006, 5000, 5001, 9000, 8888,
    ]
    .into_iter()
    .find_map(|port| TcpListener::bind(("127.0.0.1", port)).ok())
    .expect("an available forwardable target port");
    let port = target.local_addr().expect("target address").port();
    target.set_nonblocking(true).expect("nonblocking target");
    let bearer = format!("Bearer {access}");
    let auth_headers = [
        ("Authorization", bearer.as_str()),
        ("Content-Type", "application/json"),
    ];
    let (status, _, _) = request(
        addr,
        "localhost",
        "POST",
        "/api/ports/forward",
        &[],
        &json!({"targetPort": port}).to_string(),
    );
    assert_eq!(status, 401);
    let (pairing, _, _) = auth.mint_pairing().expect("mint limited pairing");
    let limited = auth
        .exchange_pairing(&pairing, Some(&["session:read".to_owned()]), None)
        .expect("limited grant");
    let limited = format!(
        "Bearer {}",
        limited["accessToken"].as_str().expect("limited token")
    );
    let (status, _, _) = request(
        addr,
        "localhost",
        "POST",
        "/api/ports/forward",
        &[("Authorization", &limited)],
        &json!({"targetPort": port}).to_string(),
    );
    assert_eq!(status, 403);
    let (status, _, _) = request(
        addr,
        "localhost",
        "POST",
        "/api/ports/forward",
        &auth_headers,
        &json!({"targetPort": 0}).to_string(),
    );
    assert_eq!(status, 400);
    let (status, _, body) = request(
        addr,
        "localhost",
        "POST",
        "/api/ports/forward",
        &auth_headers,
        &json!({"targetPort": port}).to_string(),
    );
    assert_eq!(status, 200, "{body}");
    let opened: Value = serde_json::from_str(&body).expect("forward JSON");
    let id = opened["forward"]["id"].as_str().expect("forward id");
    assert_eq!(opened["forward"]["targetPort"], port);
    assert!(
        opened["connectTicket"]
            .as_str()
            .is_some_and(|s| !s.is_empty())
    );
    let (status, _, body) = request(
        addr,
        "localhost",
        "POST",
        "/api/ports/enter",
        &auth_headers,
        &json!({"id": id}).to_string(),
    );
    assert_eq!(status, 200, "{body}");
    let entered: Value = serde_json::from_str(&body).expect("enter JSON");
    let enter_path = entered["enterPath"].as_str().expect("enter path");
    let (status, headers, _) = request(addr, "localhost", "GET", enter_path, &[], "");
    assert_eq!(status, 302);
    let location = header(&headers, "location");
    let (origin, path) = location
        .split_once("/.poracode-forward/exchange?")
        .expect("exchange URL");
    let exchange_path = format!("/.poracode-forward/exchange?{path}");
    let host = origin.strip_prefix("https://").expect("HTTPS origin");
    assert!(host.starts_with("f-0123456789abcdef01234567-"));
    let (wrong, _, _) = request(addr, "wrong.example.test", "GET", &exchange_path, &[], "");
    assert_ne!(wrong, 302);
    let (status, headers, _) = request(addr, host, "GET", &exchange_path, &[], "");
    assert_eq!(status, 302);
    let cookie = header(&headers, "set-cookie");
    assert!(cookie.contains("Secure") && cookie.contains("HttpOnly") && cookie.contains("Path=/"));
    let cookie = cookie.split(';').next().expect("cookie pair").to_owned();
    let (replay, _, _) = request(addr, host, "GET", &exchange_path, &[], "");
    assert_ne!(replay, 302);
    let (unauthorized, _, _) = request(addr, host, "GET", "/hello", &[], "");
    assert!(!(200..400).contains(&unauthorized));
    let (duplicate, _, _) = request(
        addr,
        host,
        "GET",
        "/hello",
        &[("Cookie", &format!("{cookie}; {cookie}"))],
        "",
    );
    assert!(!(200..400).contains(&duplicate));
    assert_eq!(
        target
            .accept()
            .expect_err("unauthorized requests must not reach target")
            .kind(),
        std::io::ErrorKind::WouldBlock
    );
    target.set_nonblocking(false).expect("blocking target");
    let upstream = std::thread::spawn(move || {
        let (mut stream, _) = target.accept().expect("target connection");
        stream
            .set_read_timeout(Some(Duration::from_secs(5)))
            .expect("target timeout");
        let mut reader = BufReader::new(&stream);
        let mut lines = Vec::new();
        loop {
            let mut line = String::new();
            reader.read_line(&mut line).expect("target request");
            if line == "\r\n" || line.is_empty() {
                break;
            }
            lines.push(line);
        }
        stream
            .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 7\r\nConnection: close\r\n\r\nforward")
            .expect("target response");
        (lines, target)
    });
    let (status, _, body) = request(addr, host, "GET", "/hello", &[("Cookie", &cookie)], "");
    assert_eq!(status, 200, "{body}");
    assert_eq!(body, "forward");
    let (upstream_headers, mut target) = upstream.join().expect("target worker");
    let upstream_headers = upstream_headers.join("");
    assert!(upstream_headers.starts_with("GET /hello "));
    assert!(!upstream_headers.contains(&cookie));

    let payload = "browser POST: café\r\nsecond line";
    let upstream = std::thread::spawn(move || {
        let (mut stream, _) = target.accept().expect("POST target connection");
        stream
            .set_read_timeout(Some(Duration::from_secs(5)))
            .expect("POST target timeout");
        let head = read_head(&mut stream);
        assert!(head.starts_with("POST /submit HTTP/1.1"), "{head}");
        assert_eq!(
            header(&head, "content-length")
                .parse::<usize>()
                .expect("length"),
            payload.len()
        );
        assert!(!head.contains("__Host-poracode-forward"));
        let mut body = vec![0; payload.len()];
        stream.read_exact(&mut body).expect("POST target body");
        assert_eq!(body, payload.as_bytes());
        stream
            .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok")
            .expect("POST target response");
        target
    });
    let (status, _, body) = request(
        addr,
        host,
        "POST",
        "/submit",
        &[("Cookie", &cookie), ("Content-Type", "text/plain")],
        payload,
    );
    assert_eq!(status, 200, "{body}");
    assert_eq!(body, "ok");
    target = upstream.join().expect("POST target worker");

    for chunked in [false, true] {
        let (release_tx, release_rx) = std::sync::mpsc::channel();
        let upstream = std::thread::spawn(move || {
            let (mut stream, _) = target.accept().expect("SSE target connection");
            stream
                .set_read_timeout(Some(Duration::from_secs(5)))
                .expect("SSE target timeout");
            let head = read_head(&mut stream);
            assert!(head.starts_with("GET /events HTTP/1.1"), "{head}");
            stream
                .write_all(
                    b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n",
                )
                .expect("SSE headers");
            if chunked {
                stream
                    .write_all(b"Transfer-Encoding: chunked\r\n")
                    .expect("chunked header");
            }
            stream.write_all(b"\r\n").expect("end SSE headers");
            let first = b"data: first\n\n";
            if chunked {
                write!(stream, "{:x}\r\n", first.len()).expect("first chunk size");
            }
            stream.write_all(first).expect("first event");
            if chunked {
                stream.write_all(b"\r\n").expect("first chunk end");
            }
            stream.flush().expect("flush first event");
            release_rx
                .recv_timeout(Duration::from_secs(10))
                .expect("client received first event");
            let second = b"data: second\n\n";
            if chunked {
                write!(stream, "{:x}\r\n", second.len()).expect("second chunk size");
            }
            stream.write_all(second).expect("second event");
            if chunked {
                stream.write_all(b"\r\n0\r\n\r\n").expect("end chunks");
            }
            target
        });
        let mut client =
            TcpStream::connect_timeout(&addr, Duration::from_secs(5)).expect("SSE connect");
        client
            .set_read_timeout(Some(Duration::from_secs(5)))
            .expect("SSE client timeout");
        write!(
            client,
            "GET /events HTTP/1.1\r\nHost: {host}\r\nCookie: {cookie}\r\nConnection: close\r\n\r\n"
        )
        .expect("SSE request");
        if chunked {
            client
                .shutdown(std::net::Shutdown::Write)
                .expect("half-close request");
        }
        let head = read_head(&mut client);
        assert!(head.starts_with("HTTP/1.1 200"), "{head}");
        assert_eq!(header(&head, "content-type"), "text/event-stream");
        let mut reader = BufReader::new(&mut client);
        let mut received = Vec::new();
        if head
            .to_ascii_lowercase()
            .contains("transfer-encoding: chunked")
        {
            while !received.windows(2).any(|w| w == b"\n\n") {
                let mut size = String::new();
                reader.read_line(&mut size).expect("chunk size");
                let size = usize::from_str_radix(size.trim().split(';').next().expect("size"), 16)
                    .expect("valid chunk size");
                assert!(size > 0 && size <= 1024 * 1024);
                let mut chunk = vec![0; size];
                reader.read_exact(&mut chunk).expect("event chunk");
                let mut end = [0; 2];
                reader.read_exact(&mut end).expect("chunk end");
                assert_eq!(&end, b"\r\n");
                received.extend_from_slice(&chunk);
            }
        } else {
            while !received.windows(2).any(|w| w == b"\n\n") {
                assert!(received.len() < 1024 * 1024);
                let mut byte = [0];
                reader.read_exact(&mut byte).expect("event byte");
                received.push(byte[0]);
            }
        }
        assert!(
            received
                .windows(b"data: first".len())
                .any(|w| w == b"data: first")
        );
        release_tx.send(()).expect("release upstream");
        let mut rest = Vec::new();
        reader.read_to_end(&mut rest).expect("remaining events");
        assert!(
            rest.windows(b"data: second".len())
                .any(|w| w == b"data: second")
        );
        target = upstream.join().expect("SSE target worker");
    }

    let listen_port = opened["forward"]["listenPort"]
        .as_u64()
        .expect("listen port") as u16;
    let ticket = opened["connectTicket"].as_str().expect("connect ticket");
    let echo = std::thread::spawn(move || {
        let (mut stream, _) = target.accept().expect("raw target connection");
        stream
            .set_read_timeout(Some(Duration::from_secs(5)))
            .expect("target timeout");
        let mut bytes = [0; 4];
        stream.read_exact(&mut bytes).expect("raw target data");
        assert_eq!(&bytes, b"ping");
        stream.write_all(b"pong").expect("raw target response");
        target
    });
    let connect = || {
        let mut stream =
            TcpStream::connect(("127.0.0.1", listen_port)).expect("gateway connection");
        stream
            .set_read_timeout(Some(Duration::from_secs(5)))
            .expect("gateway timeout");
        stream
            .write_all(format!("{ticket}\nping").as_bytes())
            .expect("gateway request");
        stream
    };
    let mut raw = connect();
    let mut reply = [0; 4];
    raw.read_exact(&mut reply).expect("gateway response");
    assert_eq!(&reply, b"pong");
    let target = echo.join().expect("raw target worker");
    let mut replay = connect();
    assert!(replay.read_exact(&mut reply).is_err());
    target.set_nonblocking(true).expect("nonblocking target");
    assert_eq!(
        target
            .accept()
            .expect_err("ticket replay must not reach target")
            .kind(),
        std::io::ErrorKind::WouldBlock
    );

    let (rejected, head) = websocket(addr, host, "https://evil.example", &cookie);
    assert!(head.starts_with("HTTP/1.1 403"), "{head}");
    drop(rejected);
    assert_eq!(
        target
            .accept()
            .expect_err("wrong origin must not reach target")
            .kind(),
        std::io::ErrorKind::WouldBlock
    );
    target.set_nonblocking(false).expect("blocking target");
    let ws_target = std::thread::spawn(move || {
        let (mut stream, _) = target.accept().expect("WS target");
        stream
            .set_read_timeout(Some(Duration::from_secs(10)))
            .expect("WS target timeout");
        let head = read_head(&mut stream);
        assert!(head.starts_with("GET /socket HTTP/1.1"), "{head}");
        assert!(!head.contains("__Host-poracode-forward"));
        let accept = websocket_accept(header(&head, "sec-websocket-key"));
        stream.write_all(format!(
            "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: {accept}\r\n\r\n"
        ).as_bytes()).expect("WS target handshake");
        let mut frame = [0; 8];
        stream.read_exact(&mut frame).expect("masked WS frame");
        assert_eq!(&frame[..2], &[0x81, 0x82]);
        assert_eq!([frame[6] ^ frame[2], frame[7] ^ frame[3]], *b"hi");
        stream.write_all(&[0x81, 2, b'h', b'i']).expect("WS echo");
        assert_closed(&mut stream);
    });
    let (mut socket, head) = websocket(addr, host, origin, &cookie);
    assert!(head.starts_with("HTTP/1.1 101"), "{head}");
    assert_eq!(
        header(&head, "sec-websocket-accept"),
        "s3pPLMBiTxaQ9kYGzzhZRbK+xOo="
    );
    socket
        .write_all(&[0x81, 0x82, 1, 2, 3, 4, b'h' ^ 1, b'i' ^ 2])
        .expect("WS send");
    let mut frame = [0; 4];
    socket.read_exact(&mut frame).expect("WS echo");
    assert_eq!(&frame, &[0x81, 2, b'h', b'i']);

    server
        .forwards()
        .expect("forward registry")
        .set_direct_origin(None)
        .expect("disable direct origin");
    let (status, _, _) = request(
        addr,
        "localhost",
        "POST",
        "/api/ports/enter",
        &auth_headers,
        &json!({"id": id}).to_string(),
    );
    assert_eq!(status, 503);
    let (status, _, _) = request(addr, "localhost", "GET", enter_path, &[], "");
    assert_ne!(status, 302);
    let (status, _, body) = request(
        addr,
        "localhost",
        "POST",
        "/api/ports/unforward",
        &auth_headers,
        &json!({"id": id}).to_string(),
    );
    assert_eq!(status, 200, "{body}");
    assert_closed(&mut socket);
    ws_target.join().expect("WS target worker");
    let (stale, _, _) = request(addr, host, "GET", "/hello", &[("Cookie", &cookie)], "");
    assert!(!(200..400).contains(&stale));
    let (status, _, _) = request(
        addr,
        "localhost",
        "POST",
        "/api/ports/enter",
        &auth_headers,
        &json!({"id": id}).to_string(),
    );
    assert_eq!(status, 404);
    let (status, _, _) = request(addr, "localhost", "GET", enter_path, &[], "");
    assert_ne!(status, 302);

    shutdown.store(true, std::sync::atomic::Ordering::SeqCst);
    signal.trigger();
    worker.join().expect("server worker");
}
