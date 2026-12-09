//! posix pty creation and child spawning without C helpers.
//!
//! `/dev/ptmx` is opened with `O_RDWR|O_NOCTTY|O_CLOEXEC`; the pty number and
//! unlock come from `TIOCGPTN`/`TIOCSPTLCK`, so no `grantpt`/`ptsname` libc
//! helpers (and no libutil) are needed. Spawning uses `std::process::Command`
//! with a `pre_exec` hook that makes the child a session leader (`setsid`) and
//! gives it the pty slave as its controlling terminal (`TIOCSCTTY` on fd 0),
//! so its process group id equals its pid. The executor itself is
//! multi-threaded, so the hook is limited to async-signal-safe libc calls.

use std::collections::BTreeMap;
use std::fs::File;
use std::io;
use std::os::fd::{AsRawFd, FromRawFd, RawFd};
use std::os::unix::fs::OpenOptionsExt as _;
use std::os::unix::process::CommandExt as _;
use std::process::{Child, Command, Stdio};

pub struct Pty {
    pub master: File,
    pub number: u32,
}

pub fn open_pty() -> io::Result<Pty> {
    let fd = unsafe {
        libc::open(
            c"/dev/ptmx".as_ptr(),
            libc::O_RDWR | libc::O_NOCTTY | libc::O_CLOEXEC,
        )
    };
    if fd < 0 {
        return Err(io::Error::last_os_error());
    }
    let master = unsafe { File::from_raw_fd(fd) };

    let mut number: libc::c_uint = 0;
    if unsafe { libc::ioctl(fd, libc::TIOCGPTN, &mut number) } < 0 {
        return Err(io::Error::last_os_error());
    }
    let unlock: libc::c_int = 0;
    if unsafe { libc::ioctl(fd, libc::TIOCSPTLCK, &unlock) } < 0 {
        return Err(io::Error::last_os_error());
    }

    let flags = unsafe { libc::fcntl(fd, libc::F_GETFL) };
    if flags < 0 || unsafe { libc::fcntl(fd, libc::F_SETFL, flags | libc::O_NONBLOCK) } < 0 {
        return Err(io::Error::last_os_error());
    }

    Ok(Pty { master, number })
}

pub fn set_winsize(fd: RawFd, cols: u16, rows: u16) -> io::Result<()> {
    let size = libc::winsize {
        ws_row: rows,
        ws_col: cols,
        ws_xpixel: 0,
        ws_ypixel: 0,
    };
    let result = unsafe { libc::ioctl(fd, libc::TIOCSWINSZ, &size) };
    if result < 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

pub struct SpawnParams<'a> {
    pub command: &'a str,
    pub argv: &'a [String],
    pub cwd: &'a str,
    pub env: &'a BTreeMap<String, String>,
    pub cols: u16,
    pub rows: u16,
}

/// Spawn the child on the pty slave. The caller keeps the master and is
/// responsible for the child's custody (the returned handle is only a pid
/// carrier and is dropped immediately after spawn).
pub fn spawn_child(master_fd: RawFd, number: u32, params: &SpawnParams<'_>) -> io::Result<Child> {
    set_winsize(master_fd, params.cols, params.rows)?;

    let slave_path = format!("/dev/pts/{number}");
    let slave = File::options()
        .read(true)
        .write(true)
        .custom_flags(libc::O_NOCTTY)
        .open(slave_path)?;
    let stdin = slave.try_clone()?;
    let stdout = slave.try_clone()?;

    let mut command = Command::new(params.command);
    command
        .args(params.argv)
        .current_dir(params.cwd)
        .stdin(Stdio::from(stdin))
        .stdout(Stdio::from(stdout))
        .stderr(Stdio::from(slave));
    for (name, value) in params.env {
        command.env(name, value);
    }

    // SAFETY: the hook runs between fork and exec and performs only
    // async-signal-safe libc calls. `stdin` is already fd 0 in the child.
    // The daemon ignores SIGHUP/SIGPIPE for its own survival; restore the
    // default dispositions so the executed terminal payload (and its shells)
    // start with normal job-control semantics.
    unsafe {
        command.pre_exec(|| {
            libc::signal(libc::SIGHUP, libc::SIG_DFL);
            libc::signal(libc::SIGPIPE, libc::SIG_DFL);
            if libc::setsid() < 0 {
                return Err(io::Error::last_os_error());
            }
            if libc::ioctl(0, libc::TIOCSCTTY, 0) < 0 {
                return Err(io::Error::last_os_error());
            }
            Ok(())
        });
    }

    command.spawn()
}

impl AsRawFd for Pty {
    fn as_raw_fd(&self) -> RawFd {
        self.master.as_raw_fd()
    }
}
