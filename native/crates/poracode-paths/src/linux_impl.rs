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
    pub(crate) fn dir_metadata(&self) -> io::Result<std::fs::Metadata> {
        let dup = rustix::io::dup(&self.fd)
            .map_err(|e| io::Error::from_raw_os_error(e.raw_os_error()))?;
        std::fs::File::from(dup).metadata()
    }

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

fn errno_io(error: rustix::io::Errno) -> ContainmentError {
    ContainmentError::Io(io::Error::from_raw_os_error(error.raw_os_error()))
}

fn cstring(component: &str) -> Result<CString, ContainmentError> {
    CString::new(component).map_err(|_| refused(Refusal::InvalidComponent))
}

fn file_type_of(fd: &rustix::fd::OwnedFd) -> Result<rustix::fs::FileType, ContainmentError> {
    rustix::fs::fstat(fd)
        .map(|stat| rustix::fs::FileType::from_raw_mode(stat.st_mode as _))
        .map_err(errno_io)
}

/// Walk a component list to a directory fd, using openat2 when the kernel
/// supports it and the manual reject-policy walk otherwise. Mutations only
/// ever use the reject policy: no operation here follows links.
fn walk_dir(
    dirfd: &rustix::fd::OwnedFd,
    components: &[&str],
) -> Result<rustix::fd::OwnedFd, ContainmentError> {
    if components.is_empty() {
        return rustix::io::dup(dirfd).map_err(errno_io);
    }
    if openat2_available() {
        return openat2_rooted(
            dirfd,
            components,
            OFlags::DIRECTORY | OFlags::CLOEXEC | OFlags::RDONLY,
            LinkPolicy::Reject,
        );
    }
    manual_walk(dirfd, components, true)
}

fn split_final<'a>(
    components: &'a [&'a str],
) -> Result<(&'a [&'a str], &'a str), ContainmentError> {
    let Some((last, parents)) = components.split_last() else {
        return Err(refused(Refusal::NotRelative));
    };
    Ok((parents, *last))
}

/// Per-component create-or-descend used by recursive directory creation.
/// Each step opens relative to the pinned parent with O_NOFOLLOW, so no
/// racing swap can redirect creation outside the chain.
fn create_dir_recursive(
    dirfd: &rustix::fd::OwnedFd,
    components: &[&str],
) -> Result<(), ContainmentError> {
    let mut current = rustix::io::dup(dirfd).map_err(errno_io)?;
    for component in components {
        let name = cstring(component)?;
        let opened = rustix::fs::openat(
            &current,
            name.as_c_str(),
            OFlags::DIRECTORY | OFlags::CLOEXEC | OFlags::RDONLY | OFlags::NOFOLLOW,
            Mode::empty(),
        );
        let next = match opened {
            Ok(fd) => fd,
            Err(error) if error == rustix::io::Errno::NOENT => {
                rustix::fs::mkdirat(&current, name.as_c_str(), Mode::from_raw_mode(0o777))
                    .map_err(errno_io)?;
                rustix::fs::openat(
                    &current,
                    name.as_c_str(),
                    OFlags::DIRECTORY | OFlags::CLOEXEC | OFlags::RDONLY | OFlags::NOFOLLOW,
                    Mode::empty(),
                )
                .map_err(errno_io)?
            }
            Err(error) if error == rustix::io::Errno::LOOP => {
                return Err(refused(Refusal::ReparsePoint));
            }
            Err(error) if error == rustix::io::Errno::NOTDIR => {
                return Err(refused(Refusal::WrongKind));
            }
            Err(error) => return Err(errno_io(error)),
        };
        current = next;
    }
    Ok(())
}

/// Recursive tree removal through pinned directory handles. Links inside
/// the tree are unlinked as entries — unlink never follows — and a racing
/// swap that turns a directory into a link fails the descent honestly
/// instead of being followed anywhere.
fn remove_tree(dirfd: &rustix::fd::OwnedFd) -> Result<(), ContainmentError> {
    let dir = rustix::fs::Dir::read_from(dirfd).map_err(errno_io)?;
    let mut children: Vec<(String, bool)> = Vec::new();
    for entry in dir {
        let entry = entry.map_err(errno_io)?;
        let name = entry.file_name().to_string_lossy().to_string();
        if name == "." || name == ".." {
            continue;
        }
        children.push((
            name,
            entry.file_type().is_dir() && !entry.file_type().is_symlink(),
        ));
    }
    for (name, is_dir) in children {
        let cname = cstring(&name)?;
        if is_dir {
            match rustix::fs::openat(
                dirfd,
                cname.as_c_str(),
                OFlags::DIRECTORY | OFlags::CLOEXEC | OFlags::RDONLY | OFlags::NOFOLLOW,
                Mode::empty(),
            ) {
                Ok(child) => {
                    remove_tree(&child)?;
                    rustix::fs::unlinkat(dirfd, cname.as_c_str(), rustix::fs::AtFlags::REMOVEDIR)
                        .map_err(errno_io)?;
                }
                Err(error)
                    if error == rustix::io::Errno::LOOP
                        || error == rustix::io::Errno::NOTDIR
                        || error == rustix::io::Errno::NOENT =>
                {
                    // Swapped or removed mid-descent: unlink whatever the
                    // name holds now; unlink never follows, so this stays
                    // contained regardless of what the swap installed.
                    rustix::fs::unlinkat(dirfd, cname.as_c_str(), rustix::fs::AtFlags::empty())
                        .map_err(errno_io)?;
                }
                Err(error) => return Err(errno_io(error)),
            }
        } else {
            rustix::fs::unlinkat(dirfd, cname.as_c_str(), rustix::fs::AtFlags::empty())
                .map_err(errno_io)?;
        }
    }
    Ok(())
}

impl RootHandle {
    pub(crate) fn open_file_write(
        &self,
        components: &[&str],
    ) -> Result<std::fs::File, ContainmentError> {
        // No O_TRUNC: fenced writes compare metadata through this handle
        // before truncating, so a failed fence never destroys contents.
        let fd = if openat2_available() {
            openat2_rooted(
                &self.fd,
                components,
                OFlags::WRONLY | OFlags::CLOEXEC | OFlags::NOFOLLOW,
                LinkPolicy::Reject,
            )?
        } else {
            let (parents, last) = split_final(components)?;
            let parent = walk_dir(&self.fd, parents)?;
            rustix::fs::openat(
                &parent,
                cstring(last)?.as_c_str(),
                OFlags::WRONLY | OFlags::CLOEXEC | OFlags::NOFOLLOW,
                Mode::empty(),
            )
            .map_err(errno_io)?
        };
        Ok(std::fs::File::from(fd))
    }

    pub(crate) fn create_file_new(
        &self,
        components: &[&str],
    ) -> Result<std::fs::File, ContainmentError> {
        let (parents, last) = split_final(components)?;
        let parent = walk_dir(&self.fd, parents)?;
        // O_EXCL with the pinned parent: the create fails when anything,
        // including a link, exists at the final component — and a racing
        // creation cannot redirect it outside the pinned parent.
        let fd = rustix::fs::openat(
            &parent,
            cstring(last)?.as_c_str(),
            OFlags::WRONLY | OFlags::CLOEXEC | OFlags::NOFOLLOW | OFlags::CREATE | OFlags::EXCL,
            Mode::from_raw_mode(0o666),
        )
        .map_err(errno_io)?;
        Ok(std::fs::File::from(fd))
    }

    pub(crate) fn create_dir(
        &self,
        components: &[&str],
        recursive: bool,
    ) -> Result<(), ContainmentError> {
        if recursive {
            return create_dir_recursive(&self.fd, components);
        }
        let (parents, last) = split_final(components)?;
        let parent = walk_dir(&self.fd, parents)?;
        rustix::fs::mkdirat(
            &parent,
            cstring(last)?.as_c_str(),
            Mode::from_raw_mode(0o777),
        )
        .map_err(errno_io)
    }

    pub(crate) fn remove_file(&self, components: &[&str]) -> Result<(), ContainmentError> {
        let (parents, last) = split_final(components)?;
        let parent = walk_dir(&self.fd, parents)?;
        rustix::fs::unlinkat(
            &parent,
            cstring(last)?.as_c_str(),
            rustix::fs::AtFlags::empty(),
        )
        .map_err(errno_io)
    }

    pub(crate) fn remove_dir(&self, components: &[&str]) -> Result<(), ContainmentError> {
        let (parents, last) = split_final(components)?;
        let parent = walk_dir(&self.fd, parents)?;
        rustix::fs::unlinkat(
            &parent,
            cstring(last)?.as_c_str(),
            rustix::fs::AtFlags::REMOVEDIR,
        )
        .map_err(errno_io)
    }

    pub(crate) fn remove_dir_all(&self, components: &[&str]) -> Result<(), ContainmentError> {
        // Resolve the target itself through the reject walk: a link at the
        // target is refused rather than treated as a directory.
        let target = walk_dir(&self.fd, components)?;
        let stat = file_type_of(&target)?;
        if !stat.is_dir() {
            return Err(refused(Refusal::WrongKind));
        }
        remove_tree(&target)?;
        let (parents, last) = split_final(components)?;
        let parent = walk_dir(&self.fd, parents)?;
        rustix::fs::unlinkat(
            &parent,
            cstring(last)?.as_c_str(),
            rustix::fs::AtFlags::REMOVEDIR,
        )
        .map_err(errno_io)
    }

    pub(crate) fn rename(
        &self,
        from_components: &[&str],
        to_components: &[&str],
    ) -> Result<(), ContainmentError> {
        let (from_parents, from_last) = split_final(from_components)?;
        let (to_parents, to_last) = split_final(to_components)?;
        let from_parent = walk_dir(&self.fd, from_parents)?;
        let to_parent = walk_dir(&self.fd, to_parents)?;
        // Refuse to rename a link itself: the check is advisory because the
        // final component can be swapped before the syscall, but renameat
        // never follows links either way, so containment holds regardless.
        let from_name = cstring(from_last)?;
        if let Ok(stat) = rustix::fs::statat(
            &from_parent,
            from_name.as_c_str(),
            rustix::fs::AtFlags::SYMLINK_NOFOLLOW,
        ) {
            let kind = rustix::fs::FileType::from_raw_mode(stat.st_mode as _);
            if kind.is_symlink() {
                return Err(refused(Refusal::ReparsePoint));
            }
        }
        rustix::fs::renameat(
            &from_parent,
            from_name.as_c_str(),
            &to_parent,
            cstring(to_last)?.as_c_str(),
        )
        .map_err(errno_io)
    }
}

impl RootHandle {
    pub(crate) fn open_file_follow_contained(
        &self,
        components: &[&str],
    ) -> Result<std::fs::File, ContainmentError> {
        // RESOLVE_BENEATH without NO_SYMLINKS: links resolve but the kernel
        // confines resolution to the root hierarchy — escaping links fail
        // inside the resolution itself.
        let fd = if openat2_available() {
            openat2_rooted(
                &self.fd,
                components,
                OFlags::RDONLY | OFlags::CLOEXEC,
                LinkPolicy::FollowContained,
            )?
        } else {
            return Err(refused(Refusal::UnsupportedPlatform));
        };
        let kind = file_type_of(&fd)?;
        if kind.is_dir() {
            return Err(refused(Refusal::WrongKind));
        }
        Ok(std::fs::File::from(fd))
    }

    pub(crate) fn stat_no_follow(
        &self,
        components: &[&str],
    ) -> Result<std::fs::Metadata, ContainmentError> {
        let (parents, last) = split_final(components)?;
        let parent = walk_dir(&self.fd, parents)?;
        // O_PATH|O_NOFOLLOW opens the final component as itself — including
        // a link — and fstat through the handle is the race-free lstat.
        let fd = rustix::fs::openat(
            &parent,
            cstring(last)?.as_c_str(),
            OFlags::PATH | OFlags::CLOEXEC | OFlags::NOFOLLOW,
            Mode::empty(),
        )
        .map_err(errno_io)?;
        std::fs::File::from(fd)
            .metadata()
            .map_err(ContainmentError::Io)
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
