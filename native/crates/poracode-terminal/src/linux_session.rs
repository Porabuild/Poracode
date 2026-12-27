use std::fs::File;
use std::os::unix::io::{AsRawFd, FromRawFd, RawFd};
use std::time::{Duration, Instant};

/// Session custody could not be established or inspected.
#[derive(Debug)]
pub struct SessionError;

/// Signal the leader and its original process group while the direct child
/// remains unreaped. The caller must retain that child until this returns.
pub fn signal_owned_group(leader: u32, signal: i32) -> Result<(), SessionError> {
    if leader <= 1 || leader > i32::MAX as u32 {
        return Err(SessionError);
    }
    let mut failed = false;
    for pid in [leader as i32, -(leader as i32)] {
        if unsafe { libc::kill(pid, signal) } != 0
            && std::io::Error::last_os_error().raw_os_error() != Some(libc::ESRCH)
        {
            failed = true;
        }
    }
    if failed { Err(SessionError) } else { Ok(()) }
}

fn proc_session(pid: u32) -> Result<Option<(u32, u8)>, SessionError> {
    let bytes = match std::fs::read(format!("/proc/{pid}/stat")) {
        Ok(bytes) => bytes,
        Err(error)
            if error.kind() == std::io::ErrorKind::NotFound
                || error.raw_os_error() == Some(libc::ESRCH) =>
        {
            return Ok(None);
        }
        Err(_) => return Err(SessionError),
    };
    parse_proc_session(pid, &bytes)
}

fn parse_proc_session(pid: u32, bytes: &[u8]) -> Result<Option<(u32, u8)>, SessionError> {
    let end = bytes
        .iter()
        .rposition(|byte| *byte == b')')
        .ok_or(SessionError)?;
    let fields =
        std::str::from_utf8(bytes.get(end + 2..).ok_or(SessionError)?).map_err(|_| SessionError)?;
    let mut fields = fields.split_ascii_whitespace();
    let state = *fields
        .next()
        .and_then(|field| field.as_bytes().first())
        .ok_or(SessionError)?;
    let parent = fields.next().ok_or(SessionError)?;
    let group = fields.next().ok_or(SessionError)?;
    let session = fields.next().ok_or(SessionError)?;
    // Linux do_task_stat can lose the task's sighand during exit, leaving
    // these three defaults even if it sampled a live state earlier. Only
    // treat the entry as gone when the kernel confirms the PID disappeared.
    if (parent, group, session) == ("0", "-1", "-1") {
        let pid = i32::try_from(pid).map_err(|_| SessionError)?;
        // SAFETY: getsid only queries the numeric PID and takes no pointers.
        if unsafe { libc::getsid(pid) } == -1
            && std::io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH)
        {
            return Ok(None);
        }
        return Err(SessionError);
    }
    let session = session.parse().map_err(|_| SessionError)?;
    Ok(Some((session, state)))
}

fn signal_session_member(pid: u32, session: Option<u32>, signal: i32) -> Result<(), SessionError> {
    let fd = unsafe { libc::syscall(libc::SYS_pidfd_open, pid, 0) };
    if fd < 0 {
        return if std::io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH) {
            Ok(())
        } else {
            Err(SessionError)
        };
    }
    let fd = unsafe { File::from_raw_fd(fd as RawFd) };
    if let Some(session) = session {
        let Some((actual, state)) = proc_session(pid)? else {
            return Ok(());
        };
        if actual != session || matches!(state, b'Z' | b'X') {
            return Ok(());
        }
    }
    let result = unsafe {
        libc::syscall(
            libc::SYS_pidfd_send_signal,
            fd.as_raw_fd(),
            signal,
            std::ptr::null::<libc::siginfo_t>(),
            0,
        )
    };
    if result == 0 || std::io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH) {
        Ok(())
    } else {
        Err(SessionError)
    }
}

/// Scan or signal the session of an unreaped direct child. Returns whether live members were observed.
pub fn scan_session(session: u32, signal: Option<i32>) -> Result<bool, SessionError> {
    let status = std::fs::read_to_string("/proc/self/status").map_err(|_| SessionError)?;
    let mut namespace = status
        .lines()
        .find_map(|line| line.strip_prefix("NSpid:"))
        .ok_or(SessionError)?
        .split_ascii_whitespace();
    if namespace.next().and_then(|pid| pid.parse::<u32>().ok()) != Some(std::process::id())
        || namespace.next().is_some()
    {
        return Err(SessionError);
    }
    let mounts = std::fs::read_to_string("/proc/self/mountinfo").map_err(|_| SessionError)?;
    let mut proc_mounts = 0;
    for line in mounts.lines() {
        let (mount, fs) = line.split_once(" - ").ok_or(SessionError)?;
        let mut fields = mount.split_ascii_whitespace();
        let root = fields.nth(3).ok_or(SessionError)?;
        let point = fields.next().ok_or(SessionError)?;
        if point == "/proc" {
            proc_mounts += 1;
            let mut fs = fs.split_ascii_whitespace();
            if root != "/"
                || fs.next() != Some("proc")
                || !fs.nth(1).is_some_and(|options| {
                    options
                        .split(',')
                        .all(|option| !option.starts_with("hidepid=") || option == "hidepid=0")
                })
            {
                return Err(SessionError);
            }
        } else if let Some(subpath) = point.strip_prefix("/proc/") {
            let first = subpath.split('/').next().ok_or(SessionError)?;
            if first.parse::<u32>().is_ok() || matches!(first, "self" | "thread-self") {
                return Err(SessionError);
            }
        }
    }
    if proc_mounts != 1 {
        return Err(SessionError);
    }
    let (leader_session, state) = proc_session(session)?.ok_or(SessionError)?;
    if leader_session != session {
        if matches!(state, b'Z' | b'X') {
            return Ok(false);
        }
        if let Some(signal) = signal {
            signal_session_member(session, None, signal)?;
        }
        return Ok(true);
    }
    let deadline = Instant::now() + Duration::from_millis(250);
    let mut live = false;
    for entry in std::fs::read_dir("/proc").map_err(|_| SessionError)? {
        if Instant::now() >= deadline {
            return Err(SessionError);
        }
        let entry = entry.map_err(|_| SessionError)?;
        let Some(pid) = entry
            .file_name()
            .to_str()
            .and_then(|name| name.parse::<u32>().ok())
        else {
            continue;
        };
        let Some((actual, state)) = proc_session(pid)? else {
            continue;
        };
        if actual == session && !matches!(state, b'Z' | b'X') {
            live = true;
            if let Some(signal) = signal {
                signal_session_member(pid, Some(session), signal)?;
            }
        }
    }
    Ok(live)
}

/// Wait for a direct child to exit without reaping its PID.
pub fn wait_for_exit_unreaped(pid: i32) -> Result<u32, SessionError> {
    loop {
        let mut info: libc::siginfo_t = unsafe { std::mem::zeroed() };
        let result = unsafe {
            libc::waitid(
                libc::P_PID,
                pid as libc::id_t,
                &mut info,
                libc::WEXITED | libc::WNOWAIT,
            )
        };
        if result == 0 {
            let status = unsafe { info.si_status() } as u32;
            return Ok(match info.si_code {
                libc::CLD_EXITED => status,
                libc::CLD_KILLED | libc::CLD_DUMPED => 128 + status,
                _ => return Err(SessionError),
            });
        }
        if std::io::Error::last_os_error().raw_os_error() != Some(libc::EINTR) {
            return Err(SessionError);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // Above Linux's maximum PID, so getsid cannot race another test.
    const ABSENT_PID: u32 = i32::MAX as u32;

    #[test]
    fn a_peer_reaped_during_stat_does_not_abort_the_session_scan() {
        // The kernel samples the state before reading the session ID.
        for state in ["X", "Z", "S"] {
            let stat = format!("{ABSENT_PID} (exiting) {state} 0 -1 -1 0 -1");
            assert!(matches!(
                parse_proc_session(ABSENT_PID, stat.as_bytes()),
                Ok(None)
            ));
        }
    }

    #[test]
    fn an_unresolved_session_still_blocks_retirement() {
        let live = std::process::id();
        let stat = format!("{live} (present) X 0 -1 -1 0 -1");
        assert!(parse_proc_session(live, stat.as_bytes()).is_err());
        for fields in ["S 1 1 -1", "S 0 -1 -2", "X 0 -1", "S 0 -1 unknown"] {
            let stat = format!("{ABSENT_PID} (invalid) {fields}");
            assert!(parse_proc_session(ABSENT_PID, stat.as_bytes()).is_err());
        }
        assert!(matches!(
            parse_proc_session(42, b"42 (shell ) job) S 1 42 17 0 -1"),
            Ok(Some((17, b'S')))
        ));
    }
}
