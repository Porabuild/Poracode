use std::ffi::{CStr, OsStr};
use std::fs;
use std::mem::{MaybeUninit, size_of};
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

pub(crate) fn wait_for_retirement(pid: u32, timeout: Duration) -> Result<(), String> {
    if pid <= 1 || pid > i32::MAX as u32 {
        return Err("Invalid host process ID.".into());
    }
    // SAFETY: kqueue returns a new descriptor on success.
    let fd = unsafe { libc::kqueue() };
    if fd < 0 {
        return Err("Cannot observe host exit.".into());
    }
    // SAFETY: the successful kqueue result is uniquely owned here.
    let queue = unsafe { OwnedFd::from_raw_fd(fd) };
    // SAFETY: an all-zero kevent is a valid starting value.
    let mut change: libc::kevent = unsafe { std::mem::zeroed() };
    change.ident = pid as libc::uintptr_t;
    change.filter = libc::EVFILT_PROC;
    change.flags = libc::EV_ADD | libc::EV_ONESHOT;
    change.fflags = libc::NOTE_EXIT;
    // SAFETY: the change points to one initialized kevent; no output is requested.
    let registered = unsafe {
        libc::kevent(
            queue.as_raw_fd(),
            &change,
            1,
            std::ptr::null_mut(),
            0,
            std::ptr::null(),
        )
    };
    if registered < 0 {
        return if std::io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH) {
            Ok(())
        } else {
            Err("Cannot observe host exit.".into())
        };
    }
    let deadline = Instant::now()
        .checked_add(timeout)
        .ok_or("Invalid host exit timeout.")?;
    loop {
        let remaining = deadline.saturating_duration_since(Instant::now());
        let interval = libc::timespec {
            tv_sec: remaining.as_secs().min(libc::time_t::MAX as u64) as libc::time_t,
            tv_nsec: remaining.subsec_nanos() as libc::c_long,
        };
        // SAFETY: an all-zero kevent is a valid output buffer.
        let mut event: libc::kevent = unsafe { std::mem::zeroed() };
        // SAFETY: the output and timeout pointers are valid for this call.
        let count = unsafe {
            libc::kevent(
                queue.as_raw_fd(),
                std::ptr::null(),
                0,
                &mut event,
                1,
                &interval,
            )
        };
        if count < 0 {
            if std::io::Error::last_os_error().raw_os_error() == Some(libc::EINTR)
                && Instant::now() < deadline
            {
                continue;
            }
            return Err("Host exit was not confirmed.".into());
        }
        if count == 1
            && event.ident == pid as libc::uintptr_t
            && event.filter == libc::EVFILT_PROC
            && event.flags & libc::EV_ERROR == 0
            && event.fflags & libc::NOTE_EXIT != 0
        {
            return Ok(());
        }
        return Err("Host exit was not confirmed.".into());
    }
}

pub(super) fn account() -> Result<(u32, PathBuf), String> {
    // SAFETY: these functions read the current process credentials.
    let (uid, effective) = unsafe { (libc::getuid(), libc::geteuid()) };
    let console = fs::symlink_metadata("/dev/console")
        .map_err(|_| "Cannot identify the active macOS console account.")?;
    if uid == 0 || uid != effective || console.uid() != uid {
        return Err(
            "The macOS login agent requires this account's active graphical session.".into(),
        );
    }
    let mut buffer = vec![0u8; 64 * 1024];
    // SAFETY: getpwuid_r initializes the passwd record and result using the supplied buffer.
    let home = unsafe {
        let mut record = MaybeUninit::<libc::passwd>::uninit();
        let mut result = std::ptr::null_mut();
        let status = libc::getpwuid_r(
            uid,
            record.as_mut_ptr(),
            buffer.as_mut_ptr().cast(),
            buffer.len(),
            &mut result,
        );
        if status != 0 || result.is_null() || (*result).pw_dir.is_null() {
            return Err("Cannot identify the macOS account home.".into());
        }
        OsStr::from_bytes(CStr::from_ptr((*result).pw_dir).to_bytes()).to_owned()
    };
    let home = PathBuf::from(home);
    if !home.is_absolute() {
        return Err("Cannot identify the macOS account home.".into());
    }
    let home = fs::canonicalize(home).map_err(|_| "Cannot identify the macOS account home.")?;
    Ok((uid, home))
}

fn process_info(pid: u32) -> Option<(u32, u32, u64, u64)> {
    let pid = i32::try_from(pid).ok()?;
    if pid <= 1 {
        return None;
    }
    let mut info = MaybeUninit::<libc::proc_bsdinfo>::uninit();
    // SAFETY: the buffer has exactly the size required for PROC_PIDTBSDINFO.
    let size = unsafe {
        libc::proc_pidinfo(
            pid,
            libc::PROC_PIDTBSDINFO,
            0,
            info.as_mut_ptr().cast(),
            size_of::<libc::proc_bsdinfo>() as i32,
        )
    };
    if size != size_of::<libc::proc_bsdinfo>() as i32 {
        return None;
    }
    // SAFETY: proc_pidinfo reported the complete initialized record.
    let info = unsafe { info.assume_init() };
    if info.pbi_pid != pid as u32 {
        return None;
    }
    Some((
        info.pbi_ppid,
        info.pbi_uid,
        info.pbi_start_tvsec,
        info.pbi_start_tvusec,
    ))
}

pub(super) fn belongs(child: u32, parent: u32, executable: &Path) -> bool {
    if child <= 1 || parent <= 1 {
        return false;
    }
    // The caller independently verifies the host image, including an exec
    // where the service PID is now the host PID.
    if child == parent {
        return true;
    }
    let Ok(expected) = fs::canonicalize(executable) else {
        return false;
    };
    let matches_image = || {
        crate::standalone::owner_image(parent)
            .and_then(|path| fs::canonicalize(path).ok())
            .is_some_and(|path| path == expected)
    };
    let Some(parent_info) = process_info(parent) else {
        return false;
    };
    if !matches_image() {
        return false;
    }
    // SAFETY: geteuid reads the current effective account.
    let uid = unsafe { libc::geteuid() };
    if parent_info.1 != uid {
        return false;
    }
    let mut pid = child;
    let mut chain = Vec::new();
    for _ in 0..64 {
        if pid == parent {
            return matches_image()
                && process_info(parent) == Some(parent_info)
                && chain
                    .iter()
                    .all(|(pid, info)| process_info(*pid) == Some(*info));
        }
        let Some(info) = process_info(pid) else {
            return false;
        };
        if info.1 != uid || info.0 == pid || chain.iter().any(|(seen, _)| *seen == pid) {
            return false;
        }
        chain.push((pid, info));
        pid = info.0;
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::Command;

    #[test]
    fn waits_for_owned_process_exit_and_rejects_timeout() -> std::io::Result<()> {
        assert!(wait_for_retirement(std::process::id(), Duration::ZERO).is_err());
        let mut child = Command::new("/bin/sleep").arg("1").spawn()?;
        let result = wait_for_retirement(child.id(), Duration::from_secs(5));
        let status = child.wait()?;
        assert!(result.is_ok());
        assert!(status.success());
        Ok(())
    }

    #[test]
    fn rejects_unrelated_or_invalid_processes() {
        assert!(!belongs(0, std::process::id(), Path::new("/bin/sh")));
        assert!(!belongs(std::process::id(), 0, Path::new("/bin/sh")));
    }
}
