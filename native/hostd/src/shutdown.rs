//! Shared shutdown latch and loopback socket wakeups for `poracode-hostd`.

use crate::socket::PrivateClone as _;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr, TcpStream};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::Duration;

/// Back off consecutive listener failures, logging once per failure streak.
#[derive(Default)]
pub(crate) struct AcceptBackoff {
    delay: Duration,
}

impl AcceptBackoff {
    pub(crate) fn reset(&mut self) {
        self.delay = Duration::ZERO;
    }

    pub(crate) fn retry(&mut self, error: &std::io::Error, context: &str) -> Duration {
        if self.delay.is_zero() {
            eprintln!("poracode-hostd: {context}: {error}");
            self.delay = Duration::from_millis(10);
        } else {
            self.delay = (self.delay * 2).min(Duration::from_secs(1));
        }
        self.delay
    }
}

/// Wake a blocked accept even if the process has no spare socket descriptors.
pub(crate) struct ListenerStop {
    signal: ShutdownSignal,
    pub(crate) wake: crate::ws::WsWake,
}

impl ListenerStop {
    pub(crate) fn new(listener: &std::net::TcpListener) -> std::io::Result<Arc<Self>> {
        let wake = crate::ws::WsWake::new()
            .ok_or_else(|| std::io::Error::other("listener shutdown wake unavailable"))?;
        listener.set_nonblocking(true)?;
        Ok(Arc::new(Self {
            signal: ShutdownSignal::new(),
            wake,
        }))
    }

    pub(crate) fn accept(
        &self,
        listener: &std::net::TcpListener,
    ) -> std::io::Result<Option<(TcpStream, SocketAddr)>> {
        while !self.signal.is_triggered() {
            if !self.wake.wait_listener(listener) {
                if self.signal.is_triggered() {
                    break;
                }
                return Err(std::io::Error::other("listener readiness wait failed"));
            }
            match listener.accept() {
                Ok((stream, peer)) => {
                    if self.is_triggered() {
                        return Ok(None);
                    }
                    stream.set_nonblocking(false)?;
                    return Ok(Some((stream, peer)));
                }
                Err(error)
                    if matches!(
                        error.kind(),
                        std::io::ErrorKind::WouldBlock | std::io::ErrorKind::Interrupted
                    ) =>
                {
                    continue;
                }
                Err(error) => return Err(error),
            }
        }
        Ok(None)
    }

    pub(crate) fn wait_readable(
        &self,
        stream: &TcpStream,
        deadline: Option<std::time::Instant>,
    ) -> bool {
        let timeout = deadline.map_or(-1, |at| {
            at.saturating_duration_since(std::time::Instant::now())
                .as_nanos()
                .div_ceil(1_000_000)
                .min(i32::MAX as u128) as i32
        });
        !self.is_triggered() && self.wake.wait_ready(stream, false, timeout) && !self.is_triggered()
    }

    pub(crate) fn trigger(&self) {
        self.signal.trigger();
        self.wake.sender().notify();
    }

    pub(crate) fn is_triggered(&self) -> bool {
        self.signal.is_triggered()
    }

    pub(crate) fn wait_timeout(&self, delay: Duration) -> bool {
        self.signal.wait_timeout(delay)
    }
}

pub(crate) const MAX_INCOMING_SOCKETS: usize = 64;

#[derive(Default)]
struct IncomingState {
    closed: bool,
    sockets: Vec<Arc<TcpStream>>,
}

#[derive(Default, Clone)]
pub(crate) struct IncomingSockets(Arc<Mutex<IncomingState>>);

pub(crate) struct IncomingSocket {
    registry: IncomingSockets,
    socket: Arc<TcpStream>,
}

impl IncomingSockets {
    pub(crate) fn track(&self, stream: &TcpStream) -> std::io::Result<Option<IncomingSocket>> {
        let mut state = self.0.lock().unwrap_or_else(|e| e.into_inner());
        if state.closed || state.sockets.len() >= MAX_INCOMING_SOCKETS {
            return Ok(None);
        }
        let socket = Arc::new(stream.try_clone_private()?);
        state.sockets.push(Arc::clone(&socket));
        Ok(Some(IncomingSocket {
            registry: self.clone(),
            socket,
        }))
    }

    pub(crate) fn close_all(&self) {
        let sockets = {
            let mut state = self.0.lock().unwrap_or_else(|e| e.into_inner());
            state.closed = true;
            std::mem::take(&mut state.sockets)
        };
        for socket in sockets {
            let _ = socket.shutdown(std::net::Shutdown::Both);
        }
    }

    #[cfg(test)]
    pub(crate) fn len(&self) -> usize {
        self.0
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .sockets
            .len()
    }
}

impl IncomingSocket {
    pub(crate) fn is_closed(&self) -> bool {
        self.registry
            .0
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .closed
    }
}

impl Drop for IncomingSocket {
    fn drop(&mut self) {
        let mut state = self.registry.0.lock().unwrap_or_else(|e| e.into_inner());
        state.sockets.retain(|s| !Arc::ptr_eq(s, &self.socket));
    }
}

/// Coordinated shutdown latch that lets waiting threads block with zero CPU
/// wakeups and exit immediately when triggered.
#[derive(Debug, Default)]
pub struct ShutdownSignal {
    triggered: AtomicBool,
    state: Mutex<bool>,
    wake: Condvar,
}

impl ShutdownSignal {
    /// Construct an untriggered shutdown signal.
    pub const fn new() -> Self {
        Self {
            triggered: AtomicBool::new(false),
            state: Mutex::new(false),
            wake: Condvar::new(),
        }
    }

    /// Mark shutdown as requested and wake all waiting threads.
    pub fn trigger(&self) {
        self.triggered.store(true, Ordering::SeqCst);
        let mut guard = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        *guard = true;
        self.wake.notify_all();
    }

    /// Whether shutdown has been triggered.
    pub fn is_triggered(&self) -> bool {
        self.triggered.load(Ordering::SeqCst)
    }

    /// Underlying atomic flag for components that already accept `&AtomicBool`.
    pub fn flag(&self) -> &AtomicBool {
        &self.triggered
    }

    /// Block until [`Self::trigger`] has been called.
    pub fn wait(&self) {
        if self.is_triggered() {
            return;
        }
        let mut guard = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        while !*guard && !self.triggered.load(Ordering::SeqCst) {
            guard = self
                .wake
                .wait(guard)
                .unwrap_or_else(std::sync::PoisonError::into_inner);
        }
    }

    /// Block until [`Self::trigger`] is called or `duration` elapses. Returns
    /// whether shutdown is now triggered.
    pub fn wait_timeout(&self, duration: Duration) -> bool {
        if self.is_triggered() {
            return true;
        }
        let guard = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if *guard || self.triggered.load(Ordering::SeqCst) {
            return true;
        }
        let (guard, _) = self
            .wake
            .wait_timeout(guard, duration)
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        *guard || self.triggered.load(Ordering::SeqCst)
    }
}

/// Translate an unspecified bind address (`0.0.0.0` / `::`) to its matching
/// loopback address so a wakeup `TcpStream::connect` works across Windows,
/// macOS, and Linux.
pub fn wake_addr_for(addr: SocketAddr) -> SocketAddr {
    if addr.ip().is_unspecified() {
        let loopback = match addr {
            SocketAddr::V4(_) => IpAddr::V4(Ipv4Addr::LOCALHOST),
            SocketAddr::V6(_) => IpAddr::V6(Ipv6Addr::LOCALHOST),
        };
        SocketAddr::new(loopback, addr.port())
    } else {
        addr
    }
}

/// Create a Unix pipe with `FD_CLOEXEC` set on both descriptors and optional
/// `O_NONBLOCK` flags.
#[cfg(unix)]
pub fn cloexec_pipe(
    read_nonblocking: bool,
    write_nonblocking: bool,
) -> std::io::Result<(std::os::fd::OwnedFd, std::os::fd::OwnedFd)> {
    use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
    let mut fds = [-1 as libc::c_int; 2];
    // SAFETY: `fds` is a valid 2-element buffer; `pipe()` initializes both fds on 0.
    #[allow(unsafe_code)]
    if unsafe { libc::pipe(fds.as_mut_ptr()) } != 0 {
        return Err(std::io::Error::last_os_error());
    }
    // SAFETY: `fds[0]` and `fds[1]` were freshly returned by `libc::pipe`.
    #[allow(unsafe_code)]
    let (read_fd, write_fd) =
        unsafe { (OwnedFd::from_raw_fd(fds[0]), OwnedFd::from_raw_fd(fds[1])) };
    for (fd, nonblocking) in [(&read_fd, read_nonblocking), (&write_fd, write_nonblocking)] {
        let raw = fd.as_raw_fd();
        // SAFETY: `raw` is an open pipe descriptor owned by this function.
        #[allow(unsafe_code)]
        unsafe {
            let flags = libc::fcntl(raw, libc::F_GETFD);
            if flags >= 0 {
                let _ = libc::fcntl(raw, libc::F_SETFD, flags | libc::FD_CLOEXEC);
            }
            if nonblocking {
                let status = libc::fcntl(raw, libc::F_GETFL);
                if status >= 0 {
                    let _ = libc::fcntl(raw, libc::F_SETFL, status | libc::O_NONBLOCK);
                }
            }
        }
    }
    Ok((read_fd, write_fd))
}

/// Bounds the cleanup that follows a shutdown request. A process still alive
/// `deadline` after `signal` gets `flush_grace` to save pending writes, then
/// `exit` runs whether or not that finished. Nothing disarms it: a cleanup that
/// ends the process first takes these threads with it.
pub fn enforce_exit_deadline(
    signal: &'static ShutdownSignal,
    deadline: Duration,
    flush_grace: Duration,
    flush: impl FnOnce() + Send + 'static,
    exit: impl FnOnce() + Send + 'static,
) -> std::io::Result<()> {
    let watch = move || {
        signal.wait();
        std::thread::sleep(deadline);
        // On its own thread: a hung cleanup may be blocked writing to stderr.
        let _ = std::thread::Builder::new().spawn(move || {
            eprintln!(
                "poracode-hostd: shutdown exceeded its {}ms deadline; forcing exit",
                deadline.as_millis()
            );
        });
        let (done, flushed) = std::sync::mpsc::channel();
        let flusher = std::thread::Builder::new()
            .name("hostd-exit-flush".into())
            .spawn(move || {
                flush();
                let _ = done.send(());
            });
        if flusher.is_ok() {
            // A timeout or a panic both leave nothing more to wait for.
            let _ = flushed.recv_timeout(flush_grace);
        }
        exit();
    };
    std::thread::Builder::new()
        .name("hostd-exit-deadline".into())
        .spawn(watch)
        .map(drop)
}

#[cfg(test)]
#[allow(clippy::expect_used)]
mod tests {
    use super::*;
    use std::thread;
    use std::time::Instant;

    #[test]
    fn idle_listener_shutdown_wakes_without_new_connection() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
        let stop = ListenerStop::new(&listener).expect("shutdown wake");
        let waiting = Arc::clone(&stop);
        let (tx, rx) = std::sync::mpsc::channel();
        let worker = thread::spawn(move || {
            let stream = waiting.accept(&listener).expect("wait for shutdown");
            tx.send(stream.is_none()).expect("receiver");
        });
        stop.trigger();
        assert!(rx.recv_timeout(Duration::from_secs(2)).expect("shutdown"));
        worker.join().expect("join listener");
    }

    #[test]
    fn accept_failures_back_off_until_success() {
        let mut backoff = AcceptBackoff::default();
        let error = std::io::Error::other("test listener unavailable");
        let retry = |backoff: &mut AcceptBackoff| backoff.retry(&error, "test listener");
        assert_eq!(retry(&mut backoff), Duration::from_millis(10));
        assert_eq!(retry(&mut backoff), Duration::from_millis(20));
        for _ in 0..20 {
            assert!(retry(&mut backoff) <= Duration::from_secs(1));
        }
        assert_eq!(retry(&mut backoff), Duration::from_secs(1));
        backoff.reset();
        assert_eq!(retry(&mut backoff), Duration::from_millis(10));
    }

    #[test]
    fn incoming_socket_slots_release_on_drop_and_stay_closed_after_shutdown() {
        use std::io::Read;
        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
        let mut peer =
            TcpStream::connect(listener.local_addr().expect("address")).expect("connect");
        peer.set_read_timeout(Some(Duration::from_secs(2)))
            .expect("timeout");
        let (stream, _) = listener.accept().expect("accept");
        let registry = IncomingSockets::default();
        let mut slots: Vec<_> = (0..MAX_INCOMING_SOCKETS)
            .map(|_| {
                registry
                    .track(&stream)
                    .expect("clone socket")
                    .expect("capacity")
            })
            .collect();
        assert!(registry.track(&stream).expect("clone socket").is_none());
        drop(slots.pop());
        let replacement = registry
            .track(&stream)
            .expect("clone socket")
            .expect("released capacity");
        assert!(!replacement.is_closed());
        registry.close_all();
        assert!(replacement.is_closed());
        assert_eq!(registry.len(), 0);
        assert!(registry.track(&stream).expect("clone socket").is_none());
        match peer.read(&mut [0]) {
            Ok(0) => {}
            Err(e) => assert_eq!(e.kind(), std::io::ErrorKind::ConnectionReset),
            Ok(n) => assert_eq!(n, 0),
        }
    }

    #[test]
    fn a_hung_cleanup_is_flushed_then_ended_after_the_deadline() {
        let signal: &'static ShutdownSignal = Box::leak(Box::new(ShutdownSignal::new()));
        let (tx, rx) = std::sync::mpsc::channel();
        let flushed = tx.clone();
        enforce_exit_deadline(
            signal,
            Duration::from_millis(100),
            Duration::from_secs(5),
            move || flushed.send("flush").expect("receiver"),
            move || tx.send("exit").expect("receiver"),
        )
        .expect("watchdog");
        assert!(rx.recv_timeout(Duration::from_millis(300)).is_err());
        let requested = Instant::now();
        signal.trigger();
        assert_eq!(rx.recv_timeout(Duration::from_secs(5)), Ok("flush"));
        assert!(requested.elapsed() >= Duration::from_millis(100));
        assert_eq!(rx.recv_timeout(Duration::from_secs(5)), Ok("exit"));
    }

    #[test]
    fn a_hung_flush_does_not_hold_off_the_exit() {
        let signal: &'static ShutdownSignal = Box::leak(Box::new(ShutdownSignal::new()));
        let (release, hung) = std::sync::mpsc::channel::<()>();
        let (tx, rx) = std::sync::mpsc::channel();
        enforce_exit_deadline(
            signal,
            Duration::ZERO,
            Duration::from_millis(100),
            move || {
                let _ = hung.recv();
            },
            move || tx.send(()).expect("receiver"),
        )
        .expect("watchdog");
        signal.trigger();
        rx.recv_timeout(Duration::from_secs(5)).expect("exit");
        drop(release);
    }

    #[test]
    fn shutdown_signal_wakes_waiters_immediately() {
        let signal = Arc::new(ShutdownSignal::new());
        let waiter = Arc::clone(&signal);
        let started = Instant::now();
        let handle = thread::spawn(move || {
            waiter.wait();
            started.elapsed()
        });
        thread::sleep(Duration::from_millis(15));
        signal.trigger();
        let elapsed = handle.join().expect("join waiter");
        assert!(signal.is_triggered());
        assert!(elapsed < Duration::from_secs(3));
    }

    #[test]
    fn wake_addr_for_maps_unspecified_ips_to_loopback() {
        let v4_any: SocketAddr = "0.0.0.0:4321".parse().expect("v4 any");
        assert_eq!(
            wake_addr_for(v4_any),
            "127.0.0.1:4321".parse().expect("v4 loopback")
        );
        let v6_any: SocketAddr = "[::]:4321".parse().expect("v6 any");
        assert_eq!(
            wake_addr_for(v6_any),
            "[::1]:4321".parse().expect("v6 loopback")
        );
        let explicit: SocketAddr = "127.0.0.1:4321".parse().expect("v4 explicit");
        assert_eq!(wake_addr_for(explicit), explicit);
    }
}
