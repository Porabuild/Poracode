//! Linux process identity, descendant attribution, and signaling.
//!
//! PID-reuse safety: every tracked pid carries a `pidfd_open` descriptor on
//! this kernel family (WSL2 ships 6.x). Signals and liveness checks go through
//! `pidfd_send_signal`, which stays bound to the original task even if the
//! numeric pid is reused. If `pidfd_open` is unavailable the `/proc/<pid>/stat`
//! starttime is recorded and re-checked before any signal or liveness check; a
//! reused pid yields a different starttime and is treated as gone.
//!
//! Confinement: callers only signal pids they attributed to one execution
//! through `ppid` chains, session, process group, or the execution's pty
//! device. Nothing here enumerates or signals processes system-wide, and the
//! daemon never signals `-1`.

use std::fs;
use std::io;
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd, RawFd};
use std::path::Path;

#[derive(Debug, Clone, Copy)]
pub struct ProcStat {
    pub pid: i32,
    pub ppid: i32,
    pub pgrp: i32,
    pub session: i32,
    pub start_time: u64,
}

/// Parse `/proc/<pid>/stat`, using the last `)` so a comm containing spaces or
/// parentheses cannot shift the numeric fields.
pub fn read_stat(pid: i32) -> Option<ProcStat> {
    let data = fs::read(format!("/proc/{pid}/stat")).ok()?;
    let text = std::str::from_utf8(&data).ok()?;
    let close = text.rfind(')')?;
    let rest = text.get(close + 1..)?.trim_start();
    let mut fields = rest.split_ascii_whitespace();
    fields.next()?; // state
    let ppid = fields.next()?.parse().ok()?;
    let pgrp = fields.next()?.parse().ok()?;
    let session = fields.next()?.parse().ok()?;
    fields.next()?; // tty_nr
    let start_time = fields.nth(14)?.parse().ok()?; // field 22 (1-based)
    Some(ProcStat {
        pid,
        ppid,
        pgrp,
        session,
        start_time,
    })
}

/// Snapshot the process table. Used only to find pids attributable to a
/// tracked execution; attribution rules live in the daemon.
pub fn proc_table() -> Vec<ProcStat> {
    let Ok(entries) = fs::read_dir("/proc") else {
        return Vec::new();
    };
    let mut table = Vec::new();
    for entry in entries.flatten() {
        let name = entry.file_name();
        let Some(pid) = name.to_str().and_then(|value| value.parse::<i32>().ok()) else {
            continue;
        };
        if pid <= 1 {
            continue;
        }
        if let Some(stat) = read_stat(pid) {
            table.push(stat);
        }
    }
    table
}

/// True when any open descriptor of `pid` points at this execution's pty.
/// This keeps reparented, `setsid`-detached descendants attributable while
/// they still hold the terminal fds.
pub fn fd_matches_pty(pid: i32, pty_number: u32) -> bool {
    let Ok(entries) = fs::read_dir(format!("/proc/{pid}/fd")) else {
        return false;
    };
    let target = format!("/dev/pts/{pty_number}");
    for entry in entries.flatten() {
        if let Ok(link) = fs::read_link(entry.path())
            && link == Path::new(&target)
        {
            return true;
        }
    }
    false
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SignalResult {
    Delivered,
    Gone,
    Denied,
    Failed,
}

/// A pid pinned to the process it named when tracking started.
#[derive(Debug)]
pub struct TrackedProcess {
    pub pid: i32,
    start_time: u64,
    pidfd: Option<OwnedFd>,
}

impl TrackedProcess {
    pub fn open(pid: i32, expected_start: u64) -> Option<Self> {
        if pid <= 1 {
            return None;
        }
        let pidfd = open_pidfd(pid);
        let stat = read_stat(pid)?;
        if stat.start_time != expected_start {
            return None;
        }
        Some(Self {
            pid,
            start_time: stat.start_time,
            pidfd,
        })
    }

    /// Signal the pinned task; signal 0 is a liveness probe. A zombie reports
    /// `Delivered` until it is reaped, which is exactly what retirement needs.
    pub fn signal(&self, signal: i32) -> SignalResult {
        match &self.pidfd {
            Some(pidfd) => pidfd_signal(pidfd.as_raw_fd(), signal),
            None => checked_kill(self.pid, self.start_time, signal),
        }
    }

    /// The `/proc/<pid>/stat` start time this handle is pinned to. Used to
    /// reject a stale parent pid that has since been reused.
    pub fn start_time(&self) -> u64 {
        self.start_time
    }
}

fn open_pidfd(pid: i32) -> Option<OwnedFd> {
    let result = unsafe { libc::syscall(libc::SYS_pidfd_open, pid, 0) };
    let raw = i32::try_from(result).ok()?;
    if raw < 0 {
        return None;
    }
    Some(unsafe { OwnedFd::from_raw_fd(raw) })
}

fn pidfd_signal(pidfd: RawFd, signal: i32) -> SignalResult {
    let info: *const libc::siginfo_t = std::ptr::null();
    let result = unsafe { libc::syscall(libc::SYS_pidfd_send_signal, pidfd, signal, info, 0) };
    if result == 0 {
        return SignalResult::Delivered;
    }
    classify(io::Error::last_os_error())
}

fn checked_kill(pid: i32, start_time: u64, signal: i32) -> SignalResult {
    match read_stat(pid) {
        None => SignalResult::Gone,
        Some(stat) if stat.start_time != start_time => SignalResult::Gone,
        Some(_) => {
            let result = unsafe { libc::kill(pid, signal) };
            if result == 0 {
                SignalResult::Delivered
            } else {
                classify(io::Error::last_os_error())
            }
        }
    }
}

fn classify(error: io::Error) -> SignalResult {
    match error.raw_os_error() {
        Some(libc::ESRCH) => SignalResult::Gone,
        Some(libc::EPERM) => SignalResult::Denied,
        _ => SignalResult::Failed,
    }
}

/// Signal the execution's process group, but only while the named group leader
/// still exists with the expected `/proc` start time. A numeric pgid is not a
/// pidfd: after the leader exits, a later process can reuse the number. Once the
/// leader is gone the portable force path signals the pidfd-pinned descendant
/// set instead, so skipping the group signal here loses no custody.
pub fn signal_group(pgid: i32, expected_start: u64, signal: i32) -> SignalResult {
    let own = unsafe { libc::getpgrp() };
    if pgid <= 1 || pgid == own {
        return SignalResult::Denied;
    }
    match read_stat(pgid) {
        Some(stat) if stat.start_time == expected_start => {}
        Some(_) => return SignalResult::Gone,
        None => return SignalResult::Gone,
    }
    let result = unsafe { libc::kill(-pgid, signal) };
    if result == 0 {
        SignalResult::Delivered
    } else {
        classify(io::Error::last_os_error())
    }
}
