use std::net::{SocketAddr, TcpListener};
use std::sync::mpsc;

use super::*;

#[test]
fn reconnect_signal_wakes_waiters_and_closes_tracked_socket() {
    let listener = TcpListener::bind("127.0.0.1:0").expect("listen");
    let socket = TcpStream::connect(listener.local_addr().expect("address")).expect("connect");
    let (mut peer, _) = listener.accept().expect("accept");
    peer.set_read_timeout(Some(Duration::from_secs(2)))
        .expect("timeout");
    let signal = Arc::new(RelayLinkSignal::default());
    signal.track(&socket).expect("track");
    let waiter = Arc::clone(&signal);
    let thread = thread::spawn(move || waiter.wait_disconnected());
    signal.disconnected();
    assert!(thread.join().expect("waiter"));
    signal.stop();
    assert_eq!(peer.read(&mut [0]).expect("read closed socket"), 0);
    assert!(!signal.begin_attempt());
    assert!(!signal.wait_retry(Duration::from_secs(30)));
    assert!(signal.track(&socket).is_err());
}

#[test]
fn reconnect_signal_stop_interrupts_backoff() {
    let signal = Arc::new(RelayLinkSignal::default());
    let waiter = Arc::clone(&signal);
    let thread = thread::spawn(move || waiter.wait_retry(Duration::from_secs(30)));
    signal.stop();
    assert!(!thread.join().expect("waiter"));
    assert!(!signal.wait_disconnected());
}

#[test]
fn reconnect_resolver_wakes_on_completion_and_shutdown() {
    let signal = Arc::new(RelayLinkSignal::default());
    let addr: SocketAddr = "127.0.0.1:80".parse().unwrap();
    assert_eq!(
        signal
            .resolve("127.0.0.1", 80, Duration::from_secs(2))
            .unwrap(),
        vec![addr]
    );
    let (_tx, rx) = mpsc::sync_channel(1);
    lock(&signal.state).resolver = Some(rx);
    let waiter = Arc::clone(&signal);
    let worker =
        thread::spawn(move || waiter.resolve("unused.invalid", 80, Duration::from_secs(5)));
    signal.stop();
    assert_eq!(
        worker.join().unwrap().unwrap_err().kind(),
        io::ErrorKind::Interrupted
    );
}

#[test]
fn reconnect_reuses_pending_resolver_after_timeout() {
    let signal = Arc::new(RelayLinkSignal::default());
    let (tx, rx) = mpsc::sync_channel(1);
    lock(&signal.state).resolver = Some(rx);
    for _ in 0..2 {
        assert_eq!(
            signal
                .resolve("unused.invalid", 80, Duration::from_millis(5))
                .unwrap_err()
                .kind(),
            io::ErrorKind::TimedOut
        );
    }
    let address: SocketAddr = "127.0.0.1:80".parse().unwrap();
    tx.send(Ok(vec![address])).unwrap();
    assert_eq!(
        signal
            .resolve("unused.invalid", 80, Duration::from_secs(1))
            .unwrap(),
        vec![address]
    );
    assert!(lock(&signal.state).resolver.is_none());
    signal.stop();
    assert_eq!(
        signal
            .resolve("unused.invalid", 80, Duration::from_secs(1))
            .unwrap_err()
            .kind(),
        io::ErrorKind::Interrupted
    );
}

#[test]
fn partial_frame_cannot_extend_registration_deadline() {
    let listener = TcpListener::bind("127.0.0.1:0").expect("listen");
    let socket = TcpStream::connect(listener.local_addr().expect("address")).expect("connect");
    let (mut peer, _) = listener.accept().expect("accept");
    socket.set_nonblocking(true).expect("nonblocking");
    peer.write_all(&[0x80 | OP_TEXT]).expect("partial frame");
    let mut reader = FrameReader::new(RelayTransport::Plain(socket));
    reader.wake = Some(Arc::new(crate::ws::WsWake::new().expect("wake")));
    let deadline = Instant::now() + Duration::from_millis(100);
    assert!(matches!(
        reader.read_frame(Some(deadline), Some(deadline), &AtomicBool::new(false)),
        ReadOutcome::Closed
    ));
    assert!(Instant::now() < deadline + Duration::from_secs(2));
}

#[test]
fn a_stopped_pump_leaves_the_socket_for_the_close_frame() {
    let listener = TcpListener::bind("127.0.0.1:0").expect("listen");
    let socket = TcpStream::connect(listener.local_addr().expect("address")).expect("connect");
    let (mut peer, _) = listener.accept().expect("accept");
    peer.set_read_timeout(Some(Duration::from_secs(3)))
        .expect("timeout");
    let writer = Arc::new(Mutex::new(RelayTransport::Plain(
        socket.try_clone_private().expect("clone"),
    )));
    let dispatch = RequestDispatch {
        handler: Arc::new(|_, _| RelayResponse::default()),
        stream_handler: None,
        streaming: false,
        requests: http_stream::Requests::default(),
    };

    // `close` asked for the stop and has not written its Close frame yet.
    pump_control_link(
        &mut FrameReader::new(RelayTransport::Plain(socket)),
        &writer,
        &dispatch,
        &AtomicBool::new(true),
        &AtomicBool::new(true),
        None,
        CONTROL_HEARTBEAT,
    );

    send_close(&writer, CLOSE_NORMAL, "client closed");
    let mut frame = [0u8; 2];
    peer.read_exact(&mut frame).expect("close frame");
    assert_eq!(frame[0], 0x80 | OP_CLOSE);
}

#[test]
fn close_interrupts_a_saturated_writer() {
    let listener = TcpListener::bind("127.0.0.1:0").expect("listen");
    let socket = TcpStream::connect(listener.local_addr().expect("address")).expect("connect");
    let (_peer, _) = listener.accept().expect("accept");
    socket.set_nonblocking(true).expect("nonblocking");
    let mut fill = socket.try_clone_private().expect("clone");
    let data = [0u8; 65536];
    loop {
        match fill.write(&data) {
            Ok(0) => panic!("socket closed"),
            Ok(_) => {}
            Err(error) if error.kind() == io::ErrorKind::WouldBlock => break,
            Err(error) => panic!("fill socket: {error}"),
        }
    }
    let wake = Arc::new(crate::ws::WsWake::new().expect("wake"));
    let writer = Arc::new(Mutex::new(RelayTransport::Woken(
        Box::new(RelayTransport::Plain(
            socket.try_clone_private().expect("clone"),
        )),
        Arc::clone(&wake),
    )));
    let worker_writer = Arc::clone(&writer);
    let (started_tx, started_rx) = mpsc::channel();
    let (result_tx, result_rx) = mpsc::channel();
    let worker = thread::spawn(move || {
        let mut writer = lock(&worker_writer);
        started_tx.send(()).expect("started");
        let result = loop {
            if let Err(error) = writer.write_all(&[1u8; 65536]) {
                break Err::<(), _>(error);
            }
        };
        result_tx.send(result.is_err()).expect("result");
    });
    started_rx
        .recv_timeout(Duration::from_secs(2))
        .expect("writer started");
    let mut client = RelayHostClient {
        registration: RelayRegistration {
            server_id: String::new(),
            public_url: String::new(),
            forward_origin: None,
            http_streaming: false,
        },
        writer,
        shutdown: Arc::new(AtomicBool::new(false)),
        running: Arc::new(AtomicBool::new(true)),
        pump: Some(worker),
        wake: wake.sender(),
        socket,
    };
    let start = Instant::now();
    client.close();
    assert!(start.elapsed() < Duration::from_secs(2));
    assert!(
        result_rx
            .recv_timeout(Duration::from_secs(1))
            .expect("writer stopped")
    );
}

#[test]
fn control_heartbeat_closes_a_half_open_link_after_a_missing_pong() {
    let listener = TcpListener::bind("127.0.0.1:0").expect("listen");
    let socket = TcpStream::connect(listener.local_addr().expect("address")).expect("connect");
    let (mut peer, _) = listener.accept().expect("accept");
    peer.set_read_timeout(Some(Duration::from_secs(3)))
        .expect("timeout");
    socket.set_nonblocking(true).expect("nonblocking");
    let writer = Arc::new(Mutex::new(RelayTransport::Plain(
        socket.try_clone_private().expect("clone"),
    )));
    let wake = Arc::new(crate::ws::WsWake::new().expect("wake"));
    let mut reader = FrameReader::new(RelayTransport::Plain(socket));
    reader.wake = Some(wake);
    let worker = thread::spawn(move || {
        let dispatch = RequestDispatch {
            handler: Arc::new(|_, _| RelayResponse::default()),
            stream_handler: None,
            streaming: false,
            requests: http_stream::Requests::default(),
        };
        pump_control_link(
            &mut reader,
            &writer,
            &dispatch,
            &AtomicBool::new(false),
            &AtomicBool::new(true),
            None,
            Duration::from_millis(100),
        );
    });
    let mut ping = [0u8; 6];
    peer.read_exact(&mut ping).expect("first ping");
    assert_eq!(ping[0], 0x80 | OP_PING);
    peer.write_all(&[0x80 | OP_PONG, 0]).expect("pong");
    peer.read_exact(&mut ping).expect("second ping");
    assert_eq!(ping[0], 0x80 | OP_PING);
    assert_eq!(peer.read(&mut [0]).expect("closed"), 0);
    worker.join().expect("pump");
}

#[test]
fn quiet_relay_waits_for_readiness_or_deadline() {
    let listener = TcpListener::bind("127.0.0.1:0").expect("listen");
    let socket = TcpStream::connect(listener.local_addr().unwrap()).expect("connect");
    let (_peer, _) = listener.accept().expect("accept");
    let start = Instant::now();
    crate::http::wait_socket(&socket, false, Some(start + Duration::from_millis(50)))
        .expect("idle wait");
    assert!(start.elapsed() >= Duration::from_millis(25));
}

#[test]
fn tls_transport_writes_while_reader_is_idle() {
    use rustls::pki_types::{CertificateDer, PrivateKeyDer, PrivatePkcs8KeyDer, ServerName};
    let cert = CertificateDer::from(base64_decode("MIICwjCCAaqgAwIBAgIIXUExsXYEh1IwDQYJKoZIhvcNAQELBQAwFDESMBAGA1UEAxMJbG9jYWxob3N0MB4XDTI2MTIxNzA4MzYxMloXDTM2MTIxODA4MzYxMlowFDESMBAGA1UEAxMJbG9jYWxob3N0MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEA9hE0H31mNedVoQzGFIUdxOmC42WerKd1k2wHKiTlkJHC8WlHmRhc3Ojbi/r0rYBoavVWgOTTb9NbgUOvJNOcJolKN3/Wd5mexMu8XCJsJ9/0RAm+fQunGJc5C9exujkv9yA826EkxJOOlPUEBgXTnqV0Sc+BeTp1U1wqp4BpNLXcLcLxFTGprtdzvbY8JjpxguscLWMitfaX1+wx1jnXjbqlg0iYUXXePs/vbeNoKoeB1k+mwwPAJ60d5xyeX8sNcbpKB99DwjhLFIX8fJHbmy+DGJJ2YGlgCvwMC/gxnfewtJeQIyLq+gYRsYHwNSSkSmvvosLakS+O2tZELZJ9QQIDAQABoxgwFjAUBgNVHREEDTALgglsb2NhbGhvc3QwDQYJKoZIhvcNAQELBQADggEBAL5qrXmLJyhHxQrjVeHaPfJr5wwlO4/05Fn+VRUTFVJER/gQLCoLR2mfjTAy9AKhgC6/u4nIVPIkbVnKolaxpZdetItiz9Ele0EM1ICxe1kxsAJeIc5JPojtawBwWWSd566hB0PdUmaLvud4u7wtkW7CslKjDPYX8igk42ep6gRCmt5yirciwWaqqo3rqvyDiQrFqJ0O4Ol7ZBnQnzhPxt4ALA/JQOpW31SwBKcolXvRn3BGDQ4q9rzOlYETxyj2pyz/+zGKv/bc9In4/MZ12nvcW+lSSwJRO921MTy/35zchpLNjBMM9dOLKjWsuImQpjs3VkhdPGjm6A/CxAg0pYc=").expect("certificate"));
    let key = PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(base64_decode("MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQD2ETQffWY151WhDMYUhR3E6YLjZZ6sp3WTbAcqJOWQkcLxaUeZGFzc6NuL+vStgGhq9VaA5NNv01uBQ68k05wmiUo3f9Z3mZ7Ey7xcImwn3/RECb59C6cYlzkL17G6OS/3IDzboSTEk46U9QQGBdOepXRJz4F5OnVTXCqngGk0tdwtwvEVMamu13O9tjwmOnGC6xwtYyK19pfX7DHWOdeNuqWDSJhRdd4+z+9t42gqh4HWT6bDA8AnrR3nHJ5fyw1xukoH30PCOEsUhfx8kdubL4MYknZgaWAK/AwL+DGd97C0l5AjIur6BhGxgfA1JKRKa++iwtqRL47a1kQtkn1BAgMBAAECggEALHKDFcUS912oDAVAqmg5Ll53tBehB9Lf3BdBXA16IhkSO4Um17Kc45J0Rd6437Y4JknWrEWpI6Pr/Xd6ZY6LwDJAY7IFzWjEUwvyJDpbiwBbIQcZj4DRWBHIzijSA69cyKjcFVgQSinVMXbomSXoSdndHZAL9RfoJXyaf9MkLc7pHpRceykaJpWA+uD687/8/Ofd7JyZTuyTAOmgfXw+D3wuvGh4w53qPA1DN2G8BeGnJCTHXdBPJh0z7JLumqYP12OTv2Eun4Oztq0Y/lhBrDF7jeXjPes1iaYwNX5cnKuB9+9gPJ3cByNn60vQlsb5l32IRyqS/mkN1/8aSOEjeQKBgQD+OsOiBDv7E0jBBJofjJ2ydCXNgbpKyCmlZLLRFRQ/8/cX+NxY0YUTuhjR+pTAA+CD37wLn4wNFQH/8c/Aw5vsfTfwUNX2ROVNZJIFoNx4fayi29OxeSq2tV+KUNcycf43Iq/LQow4gWZmxmq0nV30YIT/w69q7hvi5rwin+WgxwKBgQD3x+NCcoq9BFFVxPYZH8xkeMJkPgISMp1ffu5wCob1gOO5/VA9VdfWtz4ouZGfHrODOPfI7ZWbqkwYQQNxqnE/i418CQTvMDOQg8bRXz/rFdS2H+i9pDJYyIizedn6IeUA6bfX/oQV4fN232s6U2gMBvxDuBa4O8AQGV0Tq535twKBgA6vwmF3sSdeA9PyuhycePe4Mf7fQa3URmOhn5rohtTy+RFPdRtEb1WmaIyo1zMIhk3X/PsG6oZO8mCgzYmrQzS0PykI4nNpo32HE9BzbIkhaXm3DVGxWEBZ1f0dknD9mNwCivlJDOSuxQWm7L8mYCkf8k78NQQOYVoITlIJvrA9AoGBAKepkDPUQeDo3QiGgGg7xhhuRkuCUfByY17NCxaxaOUS1AV0TSlTvvtBf0QbXVgodBvlHnXNniB5OYhn5aaySHNRQOmfSMF5AktVf+EI7L1sRkT+joRUaOT+vNGFMGQ7LzRQ8d+sD0CnZhEX2Pzcl1kcGPLRzD3Z4HqETyESTZE9AoGAT9ovpWXhP2XufpuGbky5g6HSDDHIyVG4KHOUmzIktbC5sWmKWaRKKo+CqCvnJ5Ar3diJsIxzNjM4KPz9Z3vJZkmdOnkjWuB+SLMsW4EnfKqTR5BODXuoElFjhMsYZkq8F22AdMr6dEXNxt71mwBQaJdmC3vjMAL5xL1iyB56xbw=").expect("key")));
    let provider = Arc::new(rustls::crypto::aws_lc_rs::default_provider());
    let server_config = rustls::ServerConfig::builder_with_provider(Arc::clone(&provider))
        .with_safe_default_protocol_versions()
        .expect("versions")
        .with_no_client_auth()
        .with_single_cert(vec![cert.clone()], key)
        .expect("server config");
    let mut roots = rustls::RootCertStore::empty();
    roots.add(cert).expect("root");
    let client_config = rustls::ClientConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .expect("versions")
        .with_root_certificates(roots)
        .with_no_client_auth();
    let listener = TcpListener::bind("127.0.0.1:0").expect("listen");
    let addr = listener.local_addr().expect("address");
    let server = thread::spawn(move || {
        let (socket, _) = listener.accept().expect("accept");
        socket
            .set_read_timeout(Some(Duration::from_secs(5)))
            .expect("timeout");
        let session = rustls::ServerConnection::new(Arc::new(server_config)).expect("server");
        let mut stream = rustls::StreamOwned::new(session, socket);
        let mut data = [0; 4];
        stream.read_exact(&mut data).expect("read");
        assert_eq!(&data, b"ping");
        stream.write_all(b"pong").expect("write");
        stream.flush().expect("flush");
    });
    let mut socket = TcpStream::connect(addr).expect("connect");
    socket
        .set_read_timeout(Some(Duration::from_secs(5)))
        .expect("timeout");
    let mut session = rustls::ClientConnection::new(
        Arc::new(client_config),
        ServerName::try_from("localhost").expect("name"),
    )
    .expect("client");
    while session.is_handshaking() {
        session.complete_io(&mut socket).expect("handshake");
    }
    socket.set_nonblocking(true).expect("nonblocking");
    let mut reader = RelayTransport::tls(session, socket).expect("TLS transport");
    let mut writer = reader.duplicate().expect("duplicate");
    let start = Instant::now();
    writer.write_all(b"ping").expect("write");
    writer.flush().expect("flush");
    assert!(start.elapsed() < Duration::from_secs(2));
    let deadline = Instant::now() + Duration::from_secs(5);
    let mut reply = [0; 4];
    let mut filled = 0;
    while filled < reply.len() {
        assert!(Instant::now() < deadline);
        match reader.read(&mut reply[filled..]) {
            Ok(0) => panic!("closed"),
            Ok(count) => filled += count,
            Err(error) if error.kind() == io::ErrorKind::WouldBlock => {
                reader
                    .wait_tls_read(Some(deadline))
                    .expect("wait for TLS data");
            }
            Err(error) => panic!("{error}"),
        }
    }
    assert_eq!(&reply, b"pong");
    server.join().expect("server thread");
}
#[test]
fn verified_registration_requires_the_local_origin_owner() {
    let config = RelayClientConfig {
        relay_addr: "localhost:1234".into(),
        server_id: "srv-1".into(),
        secret: "test".into(),
        origin_secret: Some("AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE".into()),
    };
    let mut registration = RelayRegistration {
        server_id: "srv-1".into(),
        public_url: "https://relay.example/s/srv-1/".into(),
        http_streaming: false,
        forward_origin: Some(RelayForwardOrigin {
            base_url: "https://apps.example".into(),
            owner_id: "4f1b56c1b0009ce9f47ea9ab".into(),
        }),
    };
    assert!(verified_forward_origin(&config, &registration).is_ok());
    if let Some(origin) = registration.forward_origin.as_mut() {
        origin.owner_id = "000000000000000000000000".into();
    }
    assert!(verified_forward_origin(&config, &registration).is_err());
}

#[test]
fn relay_endpoint_preserves_secure_paths_and_rejects_credentials() {
    let endpoint = relay_endpoint("wss://relay.example.test/base/host").expect("secure endpoint");
    assert!(endpoint.tls);
    assert_eq!(endpoint.host, "relay.example.test");
    assert_eq!(endpoint.port, 443);
    assert_eq!(endpoint.path, "/base/host");
    assert!(relay_endpoint("wss://user:password@relay.example.test/host").is_err());
    assert!(relay_endpoint("https://relay.example.test/host?token=x").is_err());
    let local = relay_endpoint("127.0.0.1:1234").expect("local endpoint");
    assert!(!local.tls);
    assert_eq!(local.port, 1234);
    assert_eq!(local.path, "/host");
}

fn config(addr: SocketAddr, server_id: &str) -> RelayClientConfig {
    RelayClientConfig {
        relay_addr: format!("ws://{addr}"),
        server_id: server_id.to_owned(),
        secret: "top-secret".to_owned(),
        origin_secret: Some("origin-secret".to_owned()),
    }
}

fn empty_response() -> RelayResponse {
    RelayResponse {
        status: 200,
        headers: BTreeMap::new(),
        set_cookies: Vec::new(),
        body: Vec::new(),
    }
}

fn expect_rejection(error: RelayClientError) -> (Option<u16>, String) {
    match error {
        RelayClientError::Rejected { code, reason } => (code, reason),
        other => panic!("expected registration rejection, got {other:?}"),
    }
}

fn registration_error(registered: Value) -> RelayClientError {
    let relay = MockRelay::spawn(move |mut connection| {
        let key = connection.handshake();
        connection.accept(&key);
        let register = connection.expect_json();
        assert_eq!(register["t"], json!("register"));
        connection.send_json(&registered);
        let _ = connection.read_frame();
    });
    let result =
        RelayHostClient::connect(config(relay.addr(), "srv-1"), |_request| empty_response());
    relay.join();
    result.expect_err("connect must reject the registered frame")
}

struct MockRelay {
    addr: SocketAddr,
    handle: Option<JoinHandle<()>>,
}

impl MockRelay {
    fn spawn<F>(script: F) -> Self
    where
        F: FnOnce(MockConnection) + Send + 'static,
    {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind mock relay");
        let addr = listener.local_addr().expect("mock relay addr");
        let handle = thread::spawn(move || {
            let (stream, _) = listener.accept().expect("accept mock relay");
            stream
                .set_read_timeout(Some(Duration::from_secs(5)))
                .expect("mock read timeout");
            stream
                .set_write_timeout(Some(Duration::from_secs(5)))
                .expect("mock write timeout");
            script(MockConnection {
                stream,
                buffer: Vec::new(),
                position: 0,
            });
        });
        Self {
            addr,
            handle: Some(handle),
        }
    }

    fn addr(&self) -> SocketAddr {
        self.addr
    }

    fn join(mut self) {
        self.handle
            .take()
            .expect("mock handle")
            .join()
            .expect("mock relay");
    }
}

struct MockConnection {
    stream: TcpStream,
    buffer: Vec<u8>,
    position: usize,
}

impl MockConnection {
    fn handshake(&mut self) -> String {
        let mut head = Vec::new();
        let mut byte = [0u8; 1];
        loop {
            self.read_exact(&mut byte);
            head.push(byte[0]);
            if head.ends_with(b"\r\n\r\n") {
                break;
            }
        }
        let text = String::from_utf8(head).expect("handshake utf-8");
        let mut lines = text.split("\r\n");
        assert_eq!(
            lines.next().expect("request line"),
            "GET /host HTTP/1.1",
            "relay host client must dial GET /host"
        );
        let mut headers = BTreeMap::new();
        for line in lines {
            if line.is_empty() {
                break;
            }
            if let Some((name, value)) = line.split_once(':') {
                headers.insert(name.trim().to_ascii_lowercase(), value.trim().to_owned());
            }
        }
        assert_eq!(
            headers.get("upgrade").map(String::as_str),
            Some("websocket")
        );
        assert!(
            headers
                .get("connection")
                .is_some_and(|value| value.eq_ignore_ascii_case("Upgrade")),
            "{headers:?}"
        );
        assert_eq!(
            headers.get("sec-websocket-version").map(String::as_str),
            Some("13")
        );
        headers
            .remove("sec-websocket-key")
            .expect("Sec-WebSocket-Key")
    }

    fn accept(&mut self, key: &str) {
        let response = format!(
            "HTTP/1.1 101 Switching Protocols\r\n\
             Upgrade: websocket\r\n\
             Connection: Upgrade\r\n\
             Sec-WebSocket-Accept: {}\r\n\
             \r\n",
            compute_accept(key)
        );
        self.send_raw(response.as_bytes());
    }

    fn send_raw(&mut self, bytes: &[u8]) {
        self.stream.write_all(bytes).expect("mock write");
        self.stream.flush().expect("mock flush");
    }

    fn send_json(&mut self, value: &Value) {
        self.send_raw(&test_frame(OP_TEXT, value.to_string().as_bytes(), false));
    }

    fn send_close(&mut self, code: u16, reason: &str) {
        self.send_raw(&test_frame(OP_CLOSE, &close_payload(code, reason), false));
    }

    fn send_masked_text(&mut self, value: &Value) {
        self.send_raw(&test_frame(OP_TEXT, value.to_string().as_bytes(), true));
    }

    fn send_control(&mut self, opcode: u8, payload: &[u8]) {
        self.send_raw(&test_frame(opcode, payload, false));
    }

    fn expect_json(&mut self) -> Value {
        let (opcode, payload) = self.read_frame().expect("client frame");
        assert_eq!(opcode, OP_TEXT, "expected a text control frame");
        serde_json::from_slice(&payload).expect("control frame JSON")
    }

    fn read_frame(&mut self) -> Option<(u8, Vec<u8>)> {
        let mut head = [0u8; 2];
        if !self.read_exact_or_eof(&mut head) {
            return None;
        }
        assert_eq!(head[0] & RSV_MASK, 0, "client must not set RSV bits");
        let fin = head[0] & 0x80 != 0;
        assert!(fin, "test client sends unfragmented frames");
        let opcode = head[0] & 0x0f;
        assert_ne!(head[1] & 0x80, 0, "client frames must be masked");
        let mut length = u64::from(head[1] & 0x7f);
        if length == 126 {
            let mut extended = [0u8; 2];
            self.read_exact(&mut extended);
            length = u64::from(u16::from_be_bytes(extended));
        } else if length == 127 {
            let mut extended = [0u8; 8];
            self.read_exact(&mut extended);
            length = u64::from_be_bytes(extended);
        }
        let mut mask = [0u8; 4];
        self.read_exact(&mut mask);
        let mut payload = vec![0u8; usize::try_from(length).expect("payload length")];
        if !payload.is_empty() {
            self.read_exact(&mut payload);
        }
        for (index, byte) in payload.iter_mut().enumerate() {
            *byte ^= mask[index % 4];
        }
        Some((opcode, payload))
    }

    fn read_exact_or_eof(&mut self, out: &mut [u8]) -> bool {
        let mut filled = 0usize;
        while filled < out.len() {
            if self.position < self.buffer.len() {
                let take = (self.buffer.len() - self.position).min(out.len() - filled);
                out[filled..filled + take]
                    .copy_from_slice(&self.buffer[self.position..self.position + take]);
                self.position += take;
                filled += take;
                if self.position >= self.buffer.len() {
                    self.buffer.clear();
                    self.position = 0;
                }
                continue;
            }
            let mut chunk = [0u8; 8192];
            match self.stream.read(&mut chunk) {
                Ok(0) => {
                    assert_eq!(filled, 0, "mock connection closed mid-frame");
                    return false;
                }
                Err(error)
                    if matches!(
                        error.kind(),
                        io::ErrorKind::ConnectionReset | io::ErrorKind::ConnectionAborted
                    ) =>
                {
                    assert_eq!(filled, 0, "mock connection reset mid-frame");
                    return false;
                }
                Ok(count) => {
                    self.buffer.extend_from_slice(&chunk[..count]);
                    self.position = 0;
                }
                Err(error)
                    if filled == 0
                        && matches!(
                            error.kind(),
                            io::ErrorKind::ConnectionReset
                                | io::ErrorKind::ConnectionAborted
                                | io::ErrorKind::UnexpectedEof
                        ) =>
                {
                    return false;
                }
                Err(error)
                    if error.kind() == io::ErrorKind::WouldBlock
                        || error.kind() == io::ErrorKind::TimedOut =>
                {
                    panic!("mock relay read timed out");
                }
                Err(error) => panic!("mock relay read failed: {error}"),
            }
        }
        true
    }

    fn read_exact(&mut self, out: &mut [u8]) {
        assert!(self.read_exact_or_eof(out), "mock connection closed");
    }
}

fn test_frame(opcode: u8, payload: &[u8], masked: bool) -> Vec<u8> {
    let mask = [0x11u8, 0x22, 0x33, 0x44];
    let mut frame = Vec::with_capacity(payload.len() + 14);
    frame.push(0x80 | opcode);
    let mask_bit: u8 = if masked { 0x80 } else { 0 };
    if payload.len() < 126 {
        #[allow(clippy::cast_possible_truncation)]
        frame.push(mask_bit | payload.len() as u8);
    } else if payload.len() <= u16::MAX as usize {
        frame.push(mask_bit | 126);
        #[allow(clippy::cast_possible_truncation)]
        frame.extend_from_slice(&(payload.len() as u16).to_be_bytes());
    } else {
        frame.push(mask_bit | 127);
        #[allow(clippy::cast_possible_truncation)]
        frame.extend_from_slice(&(payload.len() as u64).to_be_bytes());
    }
    if masked {
        frame.extend_from_slice(&mask);
    }
    for (index, byte) in payload.iter().enumerate() {
        frame.push(if masked {
            byte ^ mask[index % 4]
        } else {
            *byte
        });
    }
    frame
}

fn close_code(payload: &[u8]) -> Option<u16> {
    (payload.len() >= 2).then(|| u16::from_be_bytes([payload[0], payload[1]]))
}

#[test]
fn base64_and_sha1_match_known_vectors() {
    assert_eq!(base64_encode(b""), "");
    assert_eq!(base64_encode(b"f"), "Zg==");
    assert_eq!(base64_encode(b"fo"), "Zm8=");
    assert_eq!(base64_encode(b"foo"), "Zm9v");
    assert_eq!(base64_encode(b"hello world"), "aGVsbG8gd29ybGQ=");
    assert_eq!(
        base64_decode("aGVsbG8gd29ybGQ=").as_deref(),
        Some(b"hello world".as_ref())
    );
    for input in [
        "a", "ab", "abc", "====", "Zg===", "Zg =", "Zg==Zg==", "Zh==",
    ] {
        assert!(base64_decode(input).is_none(), "accepted {input:?}");
    }
    assert_eq!(
        compute_accept("dGhlIHNhbXBsZSBub25jZQ=="),
        "s3pPLMBiTxaQ9kYGzzhZRbK+xOo="
    );
    let hex = |bytes: &[u8]| bytes.iter().map(|b| format!("{b:02x}")).collect::<String>();
    assert_eq!(hex(&sha1(b"")), "da39a3ee5e6b4b0d3255bfef95601890afd80709");
    assert_eq!(
        hex(&sha1(b"abc")),
        "a9993e364706816aba3e25717850c26c9cd0d89d"
    );
}

#[test]
fn connects_registers_and_proxies_http_requests() {
    let (signal, received) = mpsc::channel();
    let relay = MockRelay::spawn(move |mut connection| {
        let key = connection.handshake();
        connection.accept(&key);
        let register = connection.expect_json();
        connection.send_json(&json!({
            "t": "registered",
            "serverId": "srv-1",
            "publicUrl": "https://relay.example/s/srv-1/",
            "forwardOrigin": {
                "baseUrl": "https://fwd.example",
                "ownerId": "0123456789abcdef01234567",
            },
            "httpStreaming": true,
        }));
        assert_eq!(register["t"], json!("register"));
        assert_eq!(register["protocolVersion"], json!(RELAY_PROTOCOL_VERSION));
        assert_eq!(register["serverId"], json!("srv-1"));
        assert_eq!(register["secret"], json!("top-secret"));
        assert_eq!(register["originSecret"], json!("origin-secret"));
        assert!(register.get("label").is_none(), "{register}");

        // Unknown additive frames are dropped without disturbing the link.
        connection.send_json(&json!({"t": "future-frame", "value": 1}));

        let request = json!({
            "t": "req",
            "id": "req-1",
            "method": "POST",
            "path": "/api/echo?x=1",
            "headers": {"content-type": "text/plain"},
            "clientId": "client-1",
            "body": base64_encode(b"hello relay"),
        });
        connection.send_json(&request);
        let response = connection.expect_json();
        assert_eq!(response["t"], json!("res"));
        assert_eq!(response["id"], request["id"]);
        assert_eq!(response["status"], json!(201));
        assert_eq!(
            response["headers"]["content-type"],
            json!("application/json")
        );
        assert_eq!(response["headers"]["x-test"], json!("1"));
        assert_eq!(response["setCookies"], json!(["session=abc; Path=/"]));
        assert_eq!(
            base64_decode(response["body"].as_str().expect("response body"))
                .expect("response body base64"),
            br#"{"ok":true}"#.to_vec()
        );

        connection.send_json(&json!({
            "t": "req",
            "id": "req-2",
            "method": "GET",
            "path": "/empty",
            "headers": {},
            "forward": {
                "forwardId": "01234567-89ab-4cde-8f01-23456789abcd",
                "origin": "https://f-0123456789abcdef01234567-0123456789ab4cde8f0123456789abcd.apps.example",
            },
        }));
        let empty_response = connection.expect_json();
        assert_eq!(empty_response["t"], json!("res"));
        assert_eq!(empty_response["status"], json!(204));
        assert_eq!(empty_response["body"], json!(""));
        assert!(
            empty_response.get("setCookies").is_none(),
            "{empty_response}"
        );

        signal.send(()).expect("signal requests served");
        let (opcode, payload) = connection.read_frame().expect("client close");
        assert_eq!(opcode, OP_CLOSE);
        assert_eq!(close_code(&payload), Some(CLOSE_NORMAL));
    });

    let captured = Arc::new(Mutex::new(Vec::<RelayRequest>::new()));
    let handler_requests = Arc::clone(&captured);
    let mut client = RelayHostClient::connect(
        config(relay.addr(), "srv-1"),
        move |request: RelayRequest| {
            handler_requests
                .lock()
                .expect("captured")
                .push(request.clone());
            if request.path == "/empty" {
                RelayResponse {
                    status: 204,
                    ..RelayResponse::default()
                }
            } else {
                RelayResponse {
                    status: 201,
                    headers: BTreeMap::from([
                        ("content-type".to_owned(), "application/json".to_owned()),
                        ("x-test".to_owned(), "1".to_owned()),
                    ]),
                    set_cookies: vec!["session=abc; Path=/".to_owned()],
                    body: br#"{"ok":true}"#.to_vec(),
                }
            }
        },
    )
    .expect("connect and register");

    assert_eq!(client.registration().server_id, "srv-1");
    assert_eq!(client.public_url(), "https://relay.example/s/srv-1/");
    let origin = client
        .registration()
        .forward_origin
        .as_ref()
        .expect("forward origin");
    assert_eq!(origin.base_url, "https://fwd.example");
    assert_eq!(origin.owner_id, "0123456789abcdef01234567");
    assert!(client.is_running());

    received
        .recv_timeout(Duration::from_secs(5))
        .expect("requests served");
    let requests = captured.lock().expect("captured requests");
    assert_eq!(requests.len(), 2);
    assert_eq!(requests[0].method, "POST");
    assert_eq!(requests[0].path, "/api/echo?x=1");
    assert_eq!(requests[0].client_id.as_deref(), Some("client-1"));
    assert_eq!(requests[0].body, b"hello relay");
    assert_eq!(requests[1].path, "/empty");
    assert!(requests[1].client_id.is_none());
    let forward = requests[1].forward.as_ref().expect("forward context");
    assert_eq!(forward.forward_id, "01234567-89ab-4cde-8f01-23456789abcd");
    assert_eq!(
        forward.origin,
        "https://f-0123456789abcdef01234567-0123456789ab4cde8f0123456789abcd.apps.example"
    );
    drop(requests);

    // Model the response writer still owning its lock when the peer signals.
    let writer = Arc::clone(&client.writer);
    let (held, acquired) = mpsc::channel();
    let response = thread::spawn(move || {
        let _guard = lock(&writer);
        held.send(()).expect("writer held");
        thread::sleep(Duration::from_millis(10));
    });
    acquired.recv().expect("writer acquired");
    client.close();
    response.join().expect("writer released");
    assert!(!client.is_running());
    relay.join();
}

#[test]
fn answers_websocket_and_text_pings_then_closes_cleanly() {
    let (signal, received) = mpsc::channel();
    let relay = MockRelay::spawn(move |mut connection| {
        let key = connection.handshake();
        connection.accept(&key);
        let _register = connection.expect_json();
        connection.send_json(&json!({
            "t": "registered",
            "serverId": "srv-1",
            "publicUrl": "https://relay.example/s/srv-1/",
        }));

        connection.send_control(OP_PING, b"heartbeat-1");
        let (opcode, payload) = connection.read_frame().expect("pong");
        assert_eq!(opcode, OP_PONG);
        assert_eq!(payload, b"heartbeat-1");

        connection.send_json(&json!({"t": "ping", "id": "text-1"}));
        let pong = connection.expect_json();
        assert_eq!(pong["t"], json!("pong"));
        assert_eq!(pong["id"], json!("text-1"));

        signal.send(()).expect("signal pongs");
        let (opcode, payload) = connection.read_frame().expect("client close");
        assert_eq!(opcode, OP_CLOSE);
        assert_eq!(close_code(&payload), Some(CLOSE_NORMAL));
    });

    let mut client =
        RelayHostClient::connect(config(relay.addr(), "srv-1"), |_request| empty_response())
            .expect("connect and register");
    received
        .recv_timeout(Duration::from_secs(5))
        .expect("pongs delivered");
    client.close();
    // Closing twice is safe and does not block.
    client.close();
    assert!(!client.is_running());
    relay.join();
}

#[test]
fn registration_close_rejection_fails_closed() {
    let relay = MockRelay::spawn(move |mut connection| {
        let key = connection.handshake();
        connection.accept(&key);
        let _register = connection.expect_json();
        connection.send_close(1008, "serverId already registered");
        let _ = connection.read_frame();
    });
    let result =
        RelayHostClient::connect(config(relay.addr(), "srv-1"), |_request| empty_response());
    relay.join();
    let error = result.expect_err("connect must fail");
    let (code, reason) = expect_rejection(error);
    assert_eq!(code, Some(1008));
    assert_eq!(reason, "serverId already registered");
}

#[test]
fn invalid_registered_frames_fail_closed() {
    let cases = [
        json!({
            "t": "registered",
            "serverId": "other-host",
            "publicUrl": "https://relay.example/s/other/",
        }),
        json!({
            "t": "registered",
            "serverId": "srv-1",
        }),
        json!({
            "t": "registered",
            "serverId": "srv-1",
            "publicUrl": "not-a-url",
        }),
        json!({
            "t": "registered",
            "serverId": "srv-1",
            "publicUrl": "https://relay.example/s/srv-1/",
            "forwardOrigin": {"baseUrl": "https://fwd.example"},
        }),
    ];
    for registered in cases {
        let error = registration_error(registered.clone());
        assert!(
            matches!(error, RelayClientError::Protocol(_)),
            "registered {registered} produced {error:?}"
        );
    }
}

#[test]
fn masked_server_frames_are_a_protocol_error() {
    let relay = MockRelay::spawn(move |mut connection| {
        let key = connection.handshake();
        connection.accept(&key);
        let _register = connection.expect_json();
        connection.send_masked_text(&json!({
            "t": "registered",
            "serverId": "srv-1",
            "publicUrl": "https://relay.example/s/srv-1/",
        }));
        let _ = connection.read_frame();
    });
    let result =
        RelayHostClient::connect(config(relay.addr(), "srv-1"), |_request| empty_response());
    relay.join();
    assert!(
        matches!(result.err(), Some(RelayClientError::Protocol(_))),
        "masked server frame must fail registration"
    );
}

#[test]
fn bad_handshakes_fail_closed() {
    let wrong_accept = MockRelay::spawn(move |mut connection| {
        let _key = connection.handshake();
        connection.send_raw(
            b"HTTP/1.1 101 Switching Protocols\r\n\
              Upgrade: websocket\r\n\
              Connection: Upgrade\r\n\
              Sec-WebSocket-Accept: bogus\r\n\r\n",
        );
    });
    let result = RelayHostClient::connect(config(wrong_accept.addr(), "srv-1"), |_request| {
        empty_response()
    });
    wrong_accept.join();
    assert!(
        matches!(result.err(), Some(RelayClientError::Handshake(_))),
        "accept mismatch must fail"
    );

    let not_upgraded = MockRelay::spawn(move |mut connection| {
        let _key = connection.handshake();
        connection.send_raw(b"HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n");
    });
    let result = RelayHostClient::connect(config(not_upgraded.addr(), "srv-1"), |_request| {
        empty_response()
    });
    not_upgraded.join();
    assert!(
        matches!(result.err(), Some(RelayClientError::Handshake(_))),
        "non-101 response must fail"
    );
}

#[test]
fn invalid_config_is_rejected_before_dialing() {
    let result = RelayHostClient::connect(
        RelayClientConfig {
            relay_addr: "127.0.0.1:1".to_owned(),
            server_id: String::new(),
            secret: "s".to_owned(),
            origin_secret: None,
        },
        |_request| empty_response(),
    );
    assert!(matches!(
        result.err(),
        Some(RelayClientError::InvalidConfig(_))
    ));
}
