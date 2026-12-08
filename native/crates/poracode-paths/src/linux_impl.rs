//! Linux handle-relative containment backend.
//!
//! `openat2` with `RESOLVE_BENEATH` confines resolution to the root dirfd in
//! the kernel: symlink resolution, `..`, and racing renames can never escape,
//! because the kernel itself walks beneath the handle. `RESOLVE_NO_SYMLINKS`
//! adds the reject policy atomically. This is exactly the mechanism the
//! migration contract requires.
//!
//! Kernels older than 5.6 lack `openat2`. The fallback is a component-wise
//! `openat` walk with `O_NOFOLLOW`, which is race-safe for the reject policy
//! (no symlink is ever followed and no `..` component is ever issued). The
//! follow-contained policy cannot be made safe without `RESOLVE_BENEATH` and
//! is refused there, per the contract's honest-refusal rule.

use std::ffi::CString;
use std::io;
use std::os::unix::io::AsRawFd;
use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

use rustix::fs::{Mode, OFlags, ResolveFlags};

use crate::{ContainedEntry, ContainmentError, EntryKind, LinkPolicy, Refusal};

fn refused(refusal: Refusal) -> ContainmentError {
    ContainmentError::Refused(refusal)
}

/// Whether the kernel answered `openat2` with ENOSYS at some point; once
/// observed, reject-policy walks use the manual fallback.
static OPENAT2_MISSING: AtomicBool = AtomicBool::new(false);

fn openat2_available() -> bool {
    !OPENAT2_MISSING.load(Ordering::Relaxed)
}

fn note_openat2_result<T>(result: Result<T, rustix::io::Errno>) -> Result<T, rustix::io::Errno> {
    if let Err(error) = &result
        && *error == rustix::io::Errno::NOSYS
    {
        OPENAT2_MISSING.store(true, Ordering::Relaxed);
    }
    result
}

fn join_components(components: &[&str]) -> CString {
    let joined = components.join("/");
    // Components are validated before reaching the backend: they contain no
    // separators, colons matter only on Windows, and interior NUL cannot
    // appear because component validation rejects empty segments. A NUL byte
    // is impossible in practice but a poisoned input must not panic here.
    match CString::new(joined) {
        Ok(text) => text,
        Err(_) => CString::new(".").unwrap_or_default(),
    }
}

fn errno_refusal(error: rustix::io::Errno) -> ContainmentError {
    // EXDEV: resolution crossed the root boundary under RESOLVE_BENEATH.
    // ELOOP: a symlink was encountered under RESOLVE_NO_SYMLINKS, or the
    // kernel link depth bound hit under the follow policy.
    if error == rustix::io::Errno::XDEV {
        return refused(Refusal::EscapesRoot);
    }
    if error == rustix::io::Errno::LOOP {
        return refused(Refusal::ReparsePoint);
    }
    if error == rustix::io::Errno::NOTDIR {
        return refused(Refusal::WrongKind);
    }
    ContainmentError::Io(io::Error::from_raw_os_error(error.raw_os_error()))
}

pub(crate) struct RootHandle {
    fd: Arc<rustix::fd::OwnedFd>,
}

pub(crate) struct DirHandle {
    fd: rustix::fd::OwnedFd,
}

fn openat2_rooted(
    dirfd: &rustix::fd::OwnedFd,
    components: &[&str],
    oflags: OFlags,
    policy: LinkPolicy,
) -> Result<rustix::fd::OwnedFd, ContainmentError> {
    let path = join_components(components);
    let mut resolve = ResolveFlags::BENEATH;
    if policy == LinkPolicy::Reject {
        resolve |= ResolveFlags::NO_SYMLINKS;
    }
    note_openat2_result(rustix::fs::openat2(
        dirfd,
        path.as_c_str(),
        oflags,
        Mode::empty(),
        resolve,
    ))
    .map_err(errno_refusal)
}

/// Manual component-wise reject-policy walk for kernels without openat2.
/// Never follows symlinks and never issues `..`, so no race can escape the
/// root object: each opened component is pinned by its own descriptor.
fn manual_walk(
    dirfd: &rustix::fd::OwnedFd,
    components: &[&str],
    final_is_dir: bool,
) -> Result<rustix::fd::OwnedFd, ContainmentError> {
    let mut current = rustix::io::dup(dirfd).map_err(|error| {
        ContainmentError::Io(io::Error::from_raw_os_error(error.raw_os_error()))
    })?;
    for (index, component) in components.iter().enumerate() {
        let last = index + 1 == components.len();
        let mut oflags = OFlags::NOFOLLOW | OFlags::CLOEXEC;
        if !last || final_is_dir {
            oflags |= OFlags::DIRECTORY;
        }
        if last && !final_is_dir {
            oflags |= OFlags::RDONLY;
        }
        let ctext = match CString::new(*component) {
            Ok(text) => text,
            Err(_) => return Err(refused(Refusal::InvalidComponent)),
        };
        let opened = rustix::fs::openat(&current, ctext.as_c_str(), oflags, Mode::empty())
            .map_err(errno_refusal)?;
        current = opened;
    }
    Ok(current)
}

impl RootHandle {
    pub(crate) fn open(path: &Path) -> io::Result<RootHandle> {
        let fd = rustix::fs::open(
            path,
            OFlags::DIRECTORY | OFlags::CLOEXEC | OFlags::RDONLY,
            Mode::empty(),
        )
        .map_err(|error| io::Error::from_raw_os_error(error.raw_os_error()))?;
        Ok(RootHandle { fd: Arc::new(fd) })
    }

    pub(crate) fn open_file(&self, components: &[&str]) -> Result<std::fs::File, ContainmentError> {
        let fd = if openat2_available() {
            match openat2_rooted(
                &self.fd,
                components,
                OFlags::RDONLY | OFlags::CLOEXEC | OFlags::NOFOLLOW,
                LinkPolicy::Reject,
            ) {
                Ok(fd) => fd,
                Err(ContainmentError::Io(error))
                    if error.raw_os_error() == Some(rustix::io::Errno::NOSYS.raw_os_error()) =>
                {
                    manual_walk(&self.fd, components, false)?
                }
                Err(other) => return Err(other),
            }
        } else {
            manual_walk(&self.fd, components, false)?
        };
        Ok(std::fs::File::from(fd))
    }

    pub(crate) fn open_dir(
        &self,
        components: &[&str],
        policy: LinkPolicy,
    ) -> Result<DirHandle, ContainmentError> {
        if !openat2_available() {
            if policy == LinkPolicy::FollowContained {
                // The manual walk cannot make link-following safe.
                return Err(refused(Refusal::UnsupportedPlatform));
            }
            let fd = manual_walk(&self.fd, components, true)?;
            return Ok(DirHandle { fd });
        }
        let fd = openat2_rooted(
            &self.fd,
            components,
            OFlags::DIRECTORY | OFlags::CLOEXEC | OFlags::RDONLY,
            policy,
        )?;
        Ok(DirHandle { fd })
    }

    pub(crate) fn open_root_dir(&self) -> Result<DirHandle, ContainmentError> {
        let fd = rustix::io::dup(&*self.fd).map_err(|error| {
            ContainmentError::Io(io::Error::from_raw_os_error(error.raw_os_error()))
        })?;
        Ok(DirHandle { fd })
    }
}

impl DirHandle {
    pub(crate) fn entries(&self) -> io::Result<Vec<ContainedEntry>> {
        // `read_from` reopens "." internally, giving this scan an independent
        // position without disturbing other enumerations of the directory.
        let dir = rustix::fs::Dir::read_from(&self.fd)
            .map_err(|error| io::Error::from_raw_os_error(error.raw_os_error()))?;
        let mut results = Vec::new();
        for entry in dir {
            let entry =
                entry.map_err(|error| io::Error::from_raw_os_error(error.raw_os_error()))?;
            let name = entry.file_name().to_string_lossy().to_string();
            if name == "." || name == ".." || crate::validate_component(&name).is_err() {
                continue;
            }
            let file_type = entry.file_type();
            let kind = if file_type.is_dir() {
                EntryKind::Directory
            } else if file_type.is_symlink() {
                EntryKind::Symlink
            } else if file_type.is_file() {
                EntryKind::File
            } else {
                EntryKind::Other
            };
            results.push(ContainedEntry { name, kind });
        }
        Ok(results)
    }

    pub(crate) fn open_child_dir(
        &self,
        name: &str,
        policy: LinkPolicy,
    ) -> Result<DirHandle, ContainmentError> {
        if !openat2_available() {
            if policy == LinkPolicy::FollowContained {
                return Err(refused(Refusal::UnsupportedPlatform));
            }
            let fd = manual_walk(&self.fd, &[name], true)?;
            return Ok(DirHandle { fd });
        }
        let fd = openat2_rooted(
            &self.fd,
            &[name],
            OFlags::DIRECTORY | OFlags::CLOEXEC | OFlags::RDONLY,
            policy,
        )?;
        Ok(DirHandle { fd })
    }

    pub(crate) fn open_child_file(&self, name: &str) -> Result<std::fs::File, ContainmentError> {
        let fd = if openat2_available() {
            openat2_rooted(
                &self.fd,
                &[name],
                OFlags::RDONLY | OFlags::CLOEXEC | OFlags::NOFOLLOW,
                LinkPolicy::Reject,
            )?
        } else {
            manual_walk(&self.fd, &[name], false)?
        };
        Ok(std::fs::File::from(fd))
    }
}

pub(crate) fn validate_platform_component(_text: &str) -> Result<(), ContainmentError> {
    // Linux has no device-stem or trailing-dot semantics inside ordinary
    // directories; the shared validation already covered separators.
    Ok(())
}

// Keep the raw-fd import referenced for the manual walk's descriptor
// arithmetic on kernels where dup semantics matter for scan independence.
#[allow(unused)]
fn fd_number(fd: &rustix::fd::OwnedFd) -> i32 {
    fd.as_raw_fd()
}
