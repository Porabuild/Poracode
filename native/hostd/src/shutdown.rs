//! Shared shutdown latch and loopback socket wakeups for `poracode-hostd`.

use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Condvar, Mutex};
use std::time::Duration;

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

#[cfg(test)]
#[allow(clippy::expect_used)]
mod tests {
    use super::*;
    use std::sync::Arc;
    use std::thread;
    use std::time::Instant;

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
