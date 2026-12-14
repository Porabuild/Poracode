//! Linux and macOS handle-relative containment.
//!
//! macOS walks pinned parent descriptors with O_NOFOLLOW. A permitted
//! symlink contributes only its target text to the remaining walk. Absolute
//! targets start again at the original root descriptor, and .. can only pop
//! a directory already opened in this walk.
//!
//! On Linux, `openat2` with `RESOLVE_BENEATH` confines resolution to the root dirfd in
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

use std::collections::VecDeque;
use std::ffi::CString;
use std::io;
use std::os::unix::ffi::OsStrExt;
#[cfg(target_os = "linux")]
use std::os::unix::io::AsRawFd;
use std::path::{Component, Path, PathBuf};
use std::sync::Arc;
#[cfg(target_os = "linux")]
use std::sync::atomic::{AtomicBool, Ordering};

#[cfg(target_os = "linux")]
use rustix::fs::ResolveFlags;
use rustix::fs::{Mode, OFlags};

use crate::{ContainedEntry, ContainmentError, EntryKind, LinkPolicy, Refusal};

/// Maximum symlink expansions per contained resolution, matching the Linux
/// kernel `MAXSYMLINKS` / Windows backend bound.
const MAX_LINK_DEPTH: usize = 40;

fn refused(refusal: Refusal) -> ContainmentError {
    ContainmentError::Refused(refusal)
}

/// Whether the kernel answered `openat2` with ENOSYS at some point; once
/// observed, reject-policy walks use the manual fallback.
#[cfg(target_os = "linux")]
static OPENAT2_MISSING: AtomicBool = AtomicBool::new(false);

#[cfg(target_os = "linux")]
fn openat2_available() -> bool {
    !OPENAT2_MISSING.load(Ordering::Relaxed)
}

#[cfg(target_os = "linux")]
fn note_openat2_result<T>(result: Result<T, rustix::io::Errno>) -> Result<T, rustix::io::Errno> {
    if let Err(error) = &result
        && *error == rustix::io::Errno::NOSYS
    {
        OPENAT2_MISSING.store(true, Ordering::Relaxed);
    }
    result
}

#[cfg(target_os = "linux")]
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

struct RootInner {
    fd: rustix::fd::OwnedFd,
    prefixes: Vec<PathBuf>,
}

pub(crate) struct RootHandle {
    inner: Arc<RootInner>,
}

pub(crate) struct DirHandle {
    fd: rustix::fd::OwnedFd,
    root: Arc<RootInner>,
    lexical: Vec<String>,
}

#[cfg(target_os = "linux")]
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

/// Fast path for Linux. On macOS and older Linux kernels, walk one
/// component at a time and apply O_NOFOLLOW at every step.
fn open_reject(
    dirfd: &rustix::fd::OwnedFd,
    components: &[&str],
    flags: OFlags,
) -> Result<rustix::fd::OwnedFd, ContainmentError> {
    #[cfg(target_os = "linux")]
    if openat2_available() {
        match openat2_rooted(dirfd, components, flags, LinkPolicy::Reject) {
            Err(ContainmentError::Io(error))
                if error.raw_os_error() == Some(rustix::io::Errno::NOSYS.raw_os_error()) => {}
            result => return result,
        }
    }
    manual_walk(dirfd, components, flags)
}

const DIRECTORY: OFlags = OFlags::DIRECTORY
    .union(OFlags::CLOEXEC)
    .union(OFlags::RDONLY);
const READ_FILE: OFlags = OFlags::RDONLY
    .union(OFlags::CLOEXEC)
    .union(OFlags::NOFOLLOW);

/// Manual component-wise reject-policy walk.
/// Never follows symlinks and never issues `..`, so no race can escape the
/// root object: each opened component is pinned by its own descriptor.
fn manual_walk(
    dirfd: &rustix::fd::OwnedFd,
    components: &[&str],
    flags: OFlags,
) -> Result<rustix::fd::OwnedFd, ContainmentError> {
    let mut current = rustix::io::dup(dirfd).map_err(|error| {
        ContainmentError::Io(io::Error::from_raw_os_error(error.raw_os_error()))
    })?;
    for (index, component) in components.iter().enumerate() {
        let last = index + 1 == components.len();
        let oflags = (if last { flags } else { DIRECTORY }) | OFlags::NOFOLLOW;
        let ctext = match CString::new(*component) {
            Ok(text) => text,
            Err(_) => return Err(refused(Refusal::InvalidComponent)),
        };
        let opened = rustix::fs::openat(&current, ctext.as_c_str(), oflags, Mode::empty())
            .map_err(|err| {
                // Darwin can report ENOTDIR for a symlink opened with
                // O_DIRECTORY|O_NOFOLLOW. Inspect the rejected entry only
                // to classify the error. Never retry the open.
                if err == rustix::io::Errno::NOTDIR
                    && let Ok(stat) = rustix::fs::statat(
                        &current,
                        ctext.as_c_str(),
                        rustix::fs::AtFlags::SYMLINK_NOFOLLOW,
                    )
                    && rustix::fs::FileType::from_raw_mode(stat.st_mode as _).is_symlink()
                {
                    return refused(Refusal::ReparsePoint);
                }
                errno_refusal(err)
            })?;
        current = opened;
    }
    Ok(current)
}

fn collect_relative_components(path: &Path) -> Result<Vec<String>, ContainmentError> {
    let mut parts = Vec::new();
    for component in path.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => parts.push("..".to_owned()),
            Component::Normal(text) => {
                let text = text
                    .to_str()
                    .ok_or_else(|| refused(Refusal::InvalidComponent))?;
                crate::validate_component(text)?;
                parts.push(text.to_owned());
            }
            Component::RootDir | Component::Prefix(_) => {
                return Err(refused(Refusal::EscapesRoot));
            }
        }
    }
    Ok(parts)
}

#[cfg(target_os = "linux")]
fn link_target(
    parent: &rustix::fd::OwnedFd,
    name: &CString,
) -> Result<Option<CString>, ContainmentError> {
    let fd = rustix::fs::openat(
        parent,
        name.as_c_str(),
        OFlags::PATH | OFlags::CLOEXEC | OFlags::NOFOLLOW,
        Mode::empty(),
    )
    .map_err(errno_refusal)?;
    if file_type_of(&fd)?.is_symlink() {
        return rustix::fs::readlinkat(&fd, "", Vec::new())
            .map(Some)
            .map_err(errno_io);
    }
    Ok(None)
}

#[cfg(target_os = "macos")]
fn link_target(
    parent: &rustix::fd::OwnedFd,
    name: &CString,
) -> Result<Option<CString>, ContainmentError> {
    // readlinkat reads a single entry. If a regular entry is replaced by
    // a link before open, the subsequent O_NOFOLLOW open refuses it.
    match rustix::fs::readlinkat(parent, name.as_c_str(), Vec::new()) {
        Ok(target) => Ok(Some(target)),
        Err(rustix::io::Errno::INVAL) => Ok(None),
        Err(error) => Err(errno_refusal(error)),
    }
}

/// Resolve a path under `LinkPolicy::FollowContained` relative to `root.fd`.
///
/// Linux fast path: let the kernel walk it atomically with `openat2(RESOLVE_BENEATH)`.
/// When the kernel answers `EXDEV`, a link target may be an absolute path that
/// still lies inside `root` (or a relative link under a nested `DirHandle`
/// whose `..` stays inside `root`). Walk component-wise through pinned parent
/// handles, opening each entry with `O_PATH | O_NOFOLLOW`, reading symlinks
/// through that pinned handle (zero TOCTOU), stripping verified root prefixes
/// component-wise for absolute targets, and re-opening non-link entries with
/// `openat2(RESOLVE_BENEATH | RESOLVE_NO_SYMLINKS)`.
fn resolve_follow_contained(
    root: &RootInner,
    start_lexical: &[String],
    components: &[&str],
    final_is_dir: bool,
) -> Result<(rustix::fd::OwnedFd, Vec<String>), ContainmentError> {
    #[cfg(target_os = "linux")]
    if !openat2_available() {
        return Err(refused(Refusal::UnsupportedPlatform));
    }

    let mut full: Vec<&str> = Vec::with_capacity(start_lexical.len() + components.len());
    for part in start_lexical {
        full.push(part.as_str());
    }
    full.extend_from_slice(components);

    if full.is_empty() {
        if !final_is_dir {
            return Err(refused(Refusal::WrongKind));
        }
        let fd = rustix::io::dup(&root.fd).map_err(errno_io)?;
        return Ok((fd, Vec::new()));
    }

    #[cfg(target_os = "linux")]
    let final_flags = if final_is_dir {
        OFlags::DIRECTORY | OFlags::CLOEXEC | OFlags::RDONLY
    } else {
        OFlags::RDONLY | OFlags::CLOEXEC
    };

    #[cfg(target_os = "linux")]
    match openat2_rooted(&root.fd, &full, final_flags, LinkPolicy::FollowContained) {
        Ok(fd) => {
            if !final_is_dir && file_type_of(&fd)?.is_dir() {
                return Err(refused(Refusal::WrongKind));
            }
            let lexical = full.into_iter().map(str::to_owned).collect();
            return Ok((fd, lexical));
        }
        Err(ContainmentError::Refused(Refusal::EscapesRoot)) => {}
        Err(other) => return Err(other),
    }

    let mut stack: Vec<(rustix::fd::OwnedFd, String)> = Vec::new();
    let mut queue: VecDeque<String> = full.into_iter().map(str::to_owned).collect();
    let mut depth: usize = 0;

    while let Some(component) = queue.pop_front() {
        if component.is_empty() || component == "." {
            continue;
        }
        if component == ".." {
            if stack.pop().is_none() {
                return Err(refused(Refusal::EscapesRoot));
            }
            continue;
        }
        crate::validate_component(&component)?;
        let is_last = queue.is_empty();
        let parent = stack.last().map_or(&root.fd, |(fd, _)| fd);
        let cname = cstring(&component)?;
        if let Some(target_cstr) = link_target(parent, &cname)? {
            depth += 1;
            if depth > MAX_LINK_DEPTH {
                return Err(refused(Refusal::ReparsePoint));
            }
            let target = Path::new(std::ffi::OsStr::from_bytes(target_cstr.as_bytes()));
            let next_parts = if target.is_absolute() {
                let rel = root
                    .prefixes
                    .iter()
                    .find_map(|prefix| target.strip_prefix(prefix).ok())
                    .ok_or_else(|| refused(Refusal::EscapesRoot))?;
                stack.clear();
                collect_relative_components(rel)?
            } else {
                collect_relative_components(target)?
            };
            for part in next_parts.into_iter().rev() {
                queue.push_front(part);
            }
            continue;
        }

        if !is_last || final_is_dir {
            let dir_fd = open_reject(parent, &[component.as_str()], DIRECTORY)?;
            stack.push((dir_fd, component));
        } else {
            let fd = open_reject(parent, &[component.as_str()], READ_FILE)?;
            if file_type_of(&fd)?.is_dir() {
                return Err(refused(Refusal::WrongKind));
            }
            let mut lexical: Vec<String> = stack.into_iter().map(|(_, name)| name).collect();
            lexical.push(component);
            return Ok((fd, lexical));
        }
    }

    if !final_is_dir {
        return Err(refused(Refusal::WrongKind));
    }
    let lexical: Vec<String> = stack.iter().map(|(_, name)| name.clone()).collect();
    let fd = match stack.pop() {
        Some((fd, _)) => fd,
        None => rustix::io::dup(&root.fd).map_err(errno_io)?,
    };
    Ok((fd, lexical))
}

impl RootHandle {
    pub(crate) fn open(path: &Path) -> io::Result<RootHandle> {
        let fd = rustix::fs::open(
            path,
            OFlags::DIRECTORY | OFlags::CLOEXEC | OFlags::RDONLY,
            Mode::empty(),
        )
        .map_err(|error| io::Error::from_raw_os_error(error.raw_os_error()))?;
        let mut prefixes = Vec::new();
        #[cfg(target_os = "linux")]
        let canonical = std::fs::read_link(format!("/proc/self/fd/{}", fd.as_raw_fd()))
            .or_else(|_| std::fs::canonicalize(path));
        #[cfg(target_os = "macos")]
        let canonical = std::fs::canonicalize(path);
        if let Ok(canonical) = canonical
            && canonical.is_absolute()
        {
            prefixes.push(canonical);
        }
        if path.is_absolute() {
            let given = path.to_path_buf();
            if !prefixes.contains(&given) {
                prefixes.push(given);
            }
        }
        Ok(RootHandle {
            inner: Arc::new(RootInner { fd, prefixes }),
        })
    }

    pub(crate) fn open_file(&self, components: &[&str]) -> Result<std::fs::File, ContainmentError> {
        let fd = open_reject(&self.inner.fd, components, READ_FILE)?;
        Ok(std::fs::File::from(fd))
    }

    pub(crate) fn open_dir(
        &self,
        components: &[&str],
        policy: LinkPolicy,
    ) -> Result<DirHandle, ContainmentError> {
        if policy == LinkPolicy::FollowContained {
            let (fd, lexical) = resolve_follow_contained(&self.inner, &[], components, true)?;
            return Ok(DirHandle {
                fd,
                root: Arc::clone(&self.inner),
                lexical,
            });
        }
        let fd = open_reject(&self.inner.fd, components, DIRECTORY)?;
        Ok(DirHandle {
            fd,
            root: Arc::clone(&self.inner),
            lexical: components.iter().map(|part| (*part).to_owned()).collect(),
        })
    }

    pub(crate) fn open_root_dir(&self) -> Result<DirHandle, ContainmentError> {
        let fd = rustix::io::dup(&self.inner.fd).map_err(|error| {
            ContainmentError::Io(io::Error::from_raw_os_error(error.raw_os_error()))
        })?;
        Ok(DirHandle {
            fd,
            root: Arc::clone(&self.inner),
            lexical: Vec::new(),
        })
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
        if policy == LinkPolicy::FollowContained {
            let (fd, lexical) = resolve_follow_contained(&self.root, &self.lexical, &[name], true)?;
            return Ok(DirHandle {
                fd,
                root: Arc::clone(&self.root),
                lexical,
            });
        }
        let fd = open_reject(&self.fd, &[name], DIRECTORY)?;
        let mut lexical = self.lexical.clone();
        lexical.push(name.to_owned());
        Ok(DirHandle {
            fd,
            root: Arc::clone(&self.root),
            lexical,
        })
    }

    pub(crate) fn open_child_file(&self, name: &str) -> Result<std::fs::File, ContainmentError> {
        let fd = open_reject(&self.fd, &[name], READ_FILE)?;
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
    open_reject(dirfd, components, DIRECTORY)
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
        let fd = open_reject(
            &self.inner.fd,
            components,
            OFlags::WRONLY | OFlags::CLOEXEC | OFlags::NOFOLLOW,
        )?;
        Ok(std::fs::File::from(fd))
    }

    pub(crate) fn create_file_new(
        &self,
        components: &[&str],
    ) -> Result<std::fs::File, ContainmentError> {
        let (parents, last) = split_final(components)?;
        let parent = walk_dir(&self.inner.fd, parents)?;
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
            return create_dir_recursive(&self.inner.fd, components);
        }
        let (parents, last) = split_final(components)?;
        let parent = walk_dir(&self.inner.fd, parents)?;
        rustix::fs::mkdirat(
            &parent,
            cstring(last)?.as_c_str(),
            Mode::from_raw_mode(0o777),
        )
        .map_err(errno_io)
    }

    pub(crate) fn remove_file(&self, components: &[&str]) -> Result<(), ContainmentError> {
        let (parents, last) = split_final(components)?;
        let parent = walk_dir(&self.inner.fd, parents)?;
        rustix::fs::unlinkat(
            &parent,
            cstring(last)?.as_c_str(),
            rustix::fs::AtFlags::empty(),
        )
        .map_err(errno_io)
    }

    pub(crate) fn remove_dir(&self, components: &[&str]) -> Result<(), ContainmentError> {
        let (parents, last) = split_final(components)?;
        let parent = walk_dir(&self.inner.fd, parents)?;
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
        let target = walk_dir(&self.inner.fd, components)?;
        let stat = file_type_of(&target)?;
        if !stat.is_dir() {
            return Err(refused(Refusal::WrongKind));
        }
        remove_tree(&target)?;
        let (parents, last) = split_final(components)?;
        let parent = walk_dir(&self.inner.fd, parents)?;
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
        self.rename_checked(from_components, to_components, false)
    }

    pub(crate) fn rename_checked(
        &self,
        from_components: &[&str],
        to_components: &[&str],
        exclusive: bool,
    ) -> Result<(), ContainmentError> {
        let (from_parents, from_last) = split_final(from_components)?;
        let (to_parents, to_last) = split_final(to_components)?;
        let from_parent = walk_dir(&self.inner.fd, from_parents)?;
        let to_parent = walk_dir(&self.inner.fd, to_parents)?;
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
        if !exclusive
            && let Ok(stat) = rustix::fs::statat(
                &to_parent,
                cstring(to_last)?.as_c_str(),
                rustix::fs::AtFlags::SYMLINK_NOFOLLOW,
            )
            && rustix::fs::FileType::from_raw_mode(stat.st_mode as _).is_symlink()
        {
            return Err(refused(Refusal::ReparsePoint));
        }
        if exclusive {
            return rustix::fs::renameat_with(
                &from_parent,
                from_name.as_c_str(),
                &to_parent,
                cstring(to_last)?.as_c_str(),
                rustix::fs::RenameFlags::NOREPLACE,
            )
            .map_err(errno_io);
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
        let (fd, _) = resolve_follow_contained(&self.inner, &[], components, false)?;
        Ok(std::fs::File::from(fd))
    }

    pub(crate) fn stat_no_follow(
        &self,
        components: &[&str],
    ) -> Result<std::fs::Metadata, ContainmentError> {
        let (parents, last) = split_final(components)?;
        let parent = walk_dir(&self.inner.fd, parents)?;
        // Both flags open a symlink itself, so fstat observes the link.
        #[cfg(target_os = "linux")]
        let flags = OFlags::PATH | OFlags::NOFOLLOW;
        #[cfg(target_os = "macos")]
        let flags = OFlags::SYMLINK | OFlags::NONBLOCK;
        let fd = rustix::fs::openat(
            &parent,
            cstring(last)?.as_c_str(),
            flags | OFlags::CLOEXEC,
            Mode::empty(),
        )
        .map_err(errno_io)?;
        std::fs::File::from(fd)
            .metadata()
            .map_err(ContainmentError::Io)
    }
}

pub(crate) fn validate_platform_component(_text: &str) -> Result<(), ContainmentError> {
    // Unix has no device-stem or trailing-dot semantics inside ordinary
    // directories; the shared validation already covered separators.
    Ok(())
}
