use crate::socket::PrivateClone as _;
use std::io::{self, Read, Write};
use std::net::{Shutdown, TcpStream};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

pub(crate) fn wait_socket(
    socket: &TcpStream,
    write: bool,
    deadline: Option<Instant>,
) -> io::Result<()> {
    let millis = deadline.map_or(-1, |limit| {
        limit
            .saturating_duration_since(Instant::now())
            .as_millis()
            .clamp(1, i32::MAX as u128) as i32
    });
    #[cfg(windows)]
    let result = {
        use std::os::windows::io::AsRawSocket;
        use windows_sys::Win32::Networking::WinSock::{POLLRDNORM, POLLWRNORM, WSAPOLLFD, WSAPoll};
        let mut fd = WSAPOLLFD {
            fd: socket.as_raw_socket() as usize,
            events: if write { POLLWRNORM } else { POLLRDNORM },
            revents: 0,
        };
        // SAFETY: socket remains live and fd is writable for the entire call.
        #[allow(unsafe_code)]
        unsafe {
            WSAPoll(&mut fd, 1, millis)
        }
    };
    #[cfg(unix)]
    let result = {
        use std::os::fd::AsRawFd;
        let mut fd = libc::pollfd {
            fd: socket.as_raw_fd(),
            events: if write { libc::POLLOUT } else { libc::POLLIN },
            revents: 0,
        };
        // SAFETY: socket remains live and fd is writable for the entire call.
        #[allow(unsafe_code)]
        unsafe {
            libc::poll(&mut fd, 1, millis)
        }
    };
    #[cfg(not(any(windows, unix)))]
    let result = {
        std::thread::sleep(Duration::from_millis(10));
        0
    };
    if result < 0 {
        let error = io::Error::last_os_error();
        if error.kind() != io::ErrorKind::Interrupted {
            return Err(error);
        }
    }
    Ok(())
}

pub(crate) enum Connection {
    Plain(TcpStream),
    Tls {
        socket: TcpStream,
        session: Arc<Mutex<rustls::StreamOwned<rustls::ServerConnection, TcpStream>>>,
    },
}

impl From<TcpStream> for Connection {
    fn from(socket: TcpStream) -> Self {
        Self::Plain(socket)
    }
}

impl Connection {
    pub(crate) fn accept(
        mut socket: TcpStream,
        config: Arc<rustls::ServerConfig>,
        shutdown: &AtomicBool,
    ) -> io::Result<Self> {
        socket.set_nonblocking(false)?;
        let deadline = Instant::now() + Duration::from_secs(10);
        let mut session = rustls::ServerConnection::new(config).map_err(io::Error::other)?;
        session.set_buffer_limit(Some(64 * 1024));
        while session.is_handshaking() || session.wants_write() {
            let remaining = deadline
                .checked_duration_since(Instant::now())
                .ok_or_else(|| {
                    io::Error::new(io::ErrorKind::TimedOut, "TLS handshake timed out")
                })?;
            if shutdown.load(Ordering::Acquire) {
                return Err(io::ErrorKind::Interrupted.into());
            }
            socket.set_read_timeout(Some(remaining.min(Duration::from_millis(250))))?;
            socket.set_write_timeout(Some(remaining.min(Duration::from_millis(250))))?;
            let result = if session.wants_write() {
                session.write_tls(&mut socket).map(|_| ())
            } else if session.wants_read() {
                match session.read_tls(&mut socket) {
                    Ok(0) => Err(io::ErrorKind::UnexpectedEof.into()),
                    Ok(_) => session
                        .process_new_packets()
                        .map(|_| ())
                        .map_err(io::Error::other),
                    Err(error) => Err(error),
                }
            } else {
                return Err(io::Error::other("TLS handshake stalled"));
            };
            match result {
                Err(error)
                    if matches!(
                        error.kind(),
                        io::ErrorKind::WouldBlock
                            | io::ErrorKind::TimedOut
                            | io::ErrorKind::Interrupted
                    ) =>
                {
                    continue;
                }
                other => other?,
            }
        }
        let clone = socket.try_clone_private()?;
        Ok(Self::Tls {
            socket: clone,
            session: Arc::new(Mutex::new(rustls::StreamOwned::new(session, socket))),
        })
    }

    pub(crate) fn socket(&self) -> &TcpStream {
        match self {
            Self::Plain(socket) | Self::Tls { socket, .. } => socket,
        }
    }

    pub(crate) fn try_clone(&self) -> io::Result<Self> {
        match self {
            Self::Plain(socket) => Ok(Self::Plain(socket.try_clone_private()?)),
            Self::Tls { socket, session } => Ok(Self::Tls {
                socket: socket.try_clone_private()?,
                session: Arc::clone(session),
            }),
        }
    }

    pub(crate) fn set_nonblocking(&self, value: bool) -> io::Result<()> {
        self.socket().set_nonblocking(value)
    }

    pub(crate) fn set_nodelay(&self, value: bool) -> io::Result<()> {
        self.socket().set_nodelay(value)
    }

    pub(crate) fn set_read_timeout(&self, value: Option<Duration>) -> io::Result<()> {
        self.socket().set_read_timeout(value)
    }

    pub(crate) fn set_write_timeout(&self, value: Option<Duration>) -> io::Result<()> {
        self.socket().set_write_timeout(value)
    }

    pub(crate) fn shutdown(&self, how: Shutdown) -> io::Result<()> {
        self.socket().shutdown(how)
    }

    pub(super) fn read_http(
        &mut self,
        buf: &mut [u8],
        deadline: Instant,
        wake: Option<&crate::ws::WsWake>,
    ) -> io::Result<usize> {
        let timeout = || {
            deadline
                .checked_duration_since(Instant::now())
                .map(|left| left.max(Duration::from_millis(1)))
                .ok_or_else(|| io::Error::from(io::ErrorKind::TimedOut))
        };
        let wait = |socket: &TcpStream, remaining: Duration| -> io::Result<()> {
            #[cfg(any(unix, windows))]
            if let Some(wake) = wake {
                let millis = remaining
                    .as_nanos()
                    .div_ceil(1_000_000)
                    .min(i32::MAX as u128) as i32;
                if !wake.wait_ready(socket, false, millis) {
                    return Err(io::ErrorKind::TimedOut.into());
                }
                return Ok(());
            }
            socket.set_read_timeout(Some(remaining))
        };
        match self {
            Self::Plain(socket) => {
                wait(socket, timeout()?)?;
                socket.read(buf)
            }
            Self::Tls { session, .. } => {
                // A single plaintext read can span many socket reads. Recheck
                // the absolute HTTP deadline even within a partial TLS record.
                let mut stream = session.lock().unwrap_or_else(|p| p.into_inner());
                let rustls::StreamOwned { conn, sock, .. } = &mut *stream;
                loop {
                    let remaining = timeout()?;
                    match conn.reader().read(buf) {
                        Err(e) if e.kind() == io::ErrorKind::WouldBlock => {}
                        result => return result,
                    }
                    wait(sock, remaining)?;
                    if conn.read_tls(sock)? == 0 {
                        return Ok(0);
                    }
                    conn.process_new_packets().map_err(io::Error::other)?;
                }
            }
        }
    }

    pub(super) fn has_buffered_plaintext(&self) -> bool {
        match self {
            Self::Plain(_) => false,
            Self::Tls { session, .. } => session
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .conn
                .reader()
                .into_first_chunk()
                .is_ok_and(|bytes| !bytes.is_empty()),
        }
    }

    pub(crate) fn close_http(&mut self) -> io::Result<()> {
        if let Self::Tls { session, .. } = self {
            let mut session = session.lock().unwrap_or_else(|p| p.into_inner());
            session.conn.send_close_notify();
            return session.flush();
        }
        self.flush()
    }

    pub(crate) fn wants_write(&self) -> bool {
        match self {
            Self::Plain(_) => false,
            Self::Tls { session, .. } => session
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .conn
                .wants_write(),
        }
    }
}

impl Read for Connection {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        match self {
            Self::Plain(socket) => socket.read(buf),
            Self::Tls { session, .. } => {
                session.lock().unwrap_or_else(|p| p.into_inner()).read(buf)
            }
        }
    }
}

impl Write for Connection {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        match self {
            Self::Plain(socket) => socket.write(buf),
            Self::Tls { session, .. } => {
                session.lock().unwrap_or_else(|p| p.into_inner()).write(buf)
            }
        }
    }

    fn flush(&mut self) -> io::Result<()> {
        match self {
            Self::Plain(socket) => socket.flush(),
            Self::Tls { session, .. } => session.lock().unwrap_or_else(|p| p.into_inner()).flush(),
        }
    }
}

#[cfg(test)]
#[allow(clippy::expect_used)]
mod tests {
    use super::*;
    use std::net::TcpListener;

    #[derive(Debug)]
    struct NoCertificate;

    impl rustls::server::ResolvesServerCert for NoCertificate {
        fn resolve(
            &self,
            _: rustls::server::ClientHello<'_>,
        ) -> Option<Arc<rustls::sign::CertifiedKey>> {
            None
        }
    }

    fn test_config() -> rustls::ServerConfig {
        rustls::ServerConfig::builder_with_provider(Arc::new(
            rustls::crypto::aws_lc_rs::default_provider(),
        ))
        .with_safe_default_protocol_versions()
        .expect("protocols")
        .with_no_client_auth()
        .with_cert_resolver(Arc::new(NoCertificate))
    }

    #[test]
    fn partial_tls_record_observes_total_read_deadline() {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind");
        let mut client =
            TcpStream::connect(listener.local_addr().expect("address")).expect("connect");
        let (socket, _) = listener.accept().expect("accept");
        let conn = rustls::ServerConnection::new(Arc::new(test_config())).expect("server");
        let mut server = Connection::Tls {
            socket: socket.try_clone_private().expect("clone"),
            session: Arc::new(Mutex::new(rustls::StreamOwned::new(conn, socket))),
        };
        let writer = std::thread::spawn(move || {
            client.write_all(&[22, 3, 3, 16, 0]).expect("record header");
            for _ in 0..50 {
                std::thread::sleep(Duration::from_millis(20));
                if client.write_all(&[0]).is_err() {
                    break;
                }
            }
        });
        let result = server.read_http(
            &mut [0; 1],
            Instant::now() + Duration::from_millis(150),
            None,
        );
        drop(server);
        writer.join().expect("writer");
        assert!(
            matches!(result, Err(error) if matches!(error.kind(), io::ErrorKind::TimedOut | io::ErrorKind::WouldBlock))
        );
    }

    #[test]
    #[cfg(any(unix, windows))]
    fn http_read_waits_past_five_seconds_when_deadline_allows() {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind");
        let mut client =
            TcpStream::connect(listener.local_addr().expect("address")).expect("connect");
        let (socket, _) = listener.accept().expect("accept");
        let mut server = Connection::from(socket);
        let wake = crate::ws::WsWake::new().expect("wake");
        let writer = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(5_200));
            client.write_all(&[42]).expect("write");
        });
        let mut byte = [0];
        let count = server
            .read_http(
                &mut byte,
                Instant::now() + Duration::from_secs(10),
                Some(&wake),
            )
            .expect("read before deadline");
        writer.join().expect("writer");
        assert_eq!(count, 1);
        assert_eq!(byte, [42]);
    }

    #[test]
    fn stalled_handshake_observes_shutdown() {
        let config = test_config();
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind");
        let _client = TcpStream::connect(listener.local_addr().expect("address")).expect("connect");
        let (socket, _) = listener.accept().expect("accept");
        let shutdown = Arc::new(AtomicBool::new(false));
        let worker_shutdown = Arc::clone(&shutdown);
        let worker = std::thread::spawn(move || {
            Connection::accept(socket, Arc::new(config), &worker_shutdown).is_err()
        });
        shutdown.store(true, Ordering::Release);
        let start = Instant::now();
        assert!(worker.join().expect("worker"));
        assert!(start.elapsed() < Duration::from_secs(2));
    }
}
