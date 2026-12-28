//! Handle-relative filesystem containment.
//!
//! This crate implements the shared containment boundary required by the
//! Rust migration contract: operations on paths under an authorized root
//! resolve component-wise relative to open directory handles, never by
//! reopening a validated pathname, so concurrent renames and link
//! replacement cannot redirect an operation outside the root. Symlinks and
//! reparse points are rejected by default, including in the final component;
//! a bounded authorized link policy re-resolves contained link targets
//! through the handle chain for traversal operations that must preserve
//! contained-follow behavior.
//!
//! The lexical layer is only a prefilter. Containment is proven by the
//! handle-relative walk itself: every component is opened relative to its
//! parent directory handle, so the result is inside the root by construction
//! even when an attacker races renames underneath.
//!
//! See `.agents/docs/workspace-plane-plan.md` and the shared containment
//! section of `.agents/docs/rust-migration.md`.

pub mod watch;

use std::fmt;
use std::io;
use std::path::{Component, Path};

#[cfg(not(any(target_os = "linux", target_os = "macos", target_os = "windows")))]
mod fallback_impl;
#[cfg(any(target_os = "linux", target_os = "macos"))]
mod unix_impl;
#[cfg(target_os = "windows")]
mod windows_impl;

#[cfg(not(any(target_os = "linux", target_os = "macos", target_os = "windows")))]
use fallback_impl as platform;
#[cfg(any(target_os = "linux", target_os = "macos"))]
use unix_impl as platform;
#[cfg(target_os = "windows")]
use windows_impl as platform;

/// How resolution treats symlinks and reparse points.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum LinkPolicy {
    /// Refuse the operation when any component, including the final one, is
    /// a symlink or reparse point. This is the default for every open.
    Reject,
    /// Resolve link targets by re-entering the contained walk, bounded by
    /// the platform reparse depth. Anything escaping the root is refused.
    /// Only traversal operations may use this policy.
    FollowContained,
}

/// Why a path was refused before or during resolution.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Refusal {
    /// Empty, absolute, prefixed, rooted, or parent-traversing path input.
    NotRelative,
    /// A component is a device stem, contains alternate-stream or separator
    /// syntax, or carries trailing dots or spaces the OS would strip.
    InvalidComponent,
    /// A symlink or reparse point was encountered under the reject policy.
    ReparsePoint,
    /// A link target resolves outside the root.
    EscapesRoot,
    /// Link resolution exceeded the platform reparse depth bound.
    DepthLimit,
    /// The final object is not the kind the operation requires.
    WrongKind,
    /// This platform cannot establish the containment guarantee.
    UnsupportedPlatform,
}

impl fmt::Display for Refusal {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let message = match self {
            Refusal::NotRelative => "path is not a normal relative path",
            Refusal::InvalidComponent => "path component is not a valid contained component",
            Refusal::ReparsePoint => "path traverses a symlink or reparse point",
            Refusal::EscapesRoot => "link target escapes the containment root",
            Refusal::DepthLimit => "link resolution depth exceeded",
            Refusal::WrongKind => "final object has the wrong kind",
            Refusal::UnsupportedPlatform => "containment is unsupported on this platform",
        };
        f.write_str(message)
    }
}

/// A containment failure: either a deterministic policy refusal or an
/// underlying IO error encountered during resolution.
#[derive(Debug)]
pub enum ContainmentError {
    Refused(Refusal),
    Io(io::Error),
}

impl fmt::Display for ContainmentError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            ContainmentError::Refused(refusal) => write!(f, "containment refused: {refusal}"),
            ContainmentError::Io(error) => write!(f, "containment IO error: {error}"),
        }
    }
}

impl std::error::Error for ContainmentError {}

impl From<io::Error> for ContainmentError {
    fn from(error: io::Error) -> Self {
        ContainmentError::Io(error)
    }
}

impl ContainmentError {
    fn refused(refusal: Refusal) -> Self {
        ContainmentError::Refused(refusal)
    }
}

/// Check relative path components without accessing the filesystem.
///
/// This does not resolve symbolic links or prove filesystem containment.
pub fn is_normal_relative_path(path: &Path) -> bool {
    let mut components = path.components().peekable();
    components.peek().is_some() && components.all(|part| matches!(part, Component::Normal(_)))
}

/// Lexical validation of one relative path as a sequence of contained
/// components. Returns the validated components in order. This is a
/// prefilter only; the handle-relative walk is the containment proof.
fn validate_components(path: &Path) -> Result<Vec<&str>, ContainmentError> {
    if !is_normal_relative_path(path) {
        return Err(ContainmentError::refused(Refusal::NotRelative));
    }
    let mut components = Vec::new();
    for part in path.components() {
        let Component::Normal(name) = part else {
            return Err(ContainmentError::refused(Refusal::NotRelative));
        };
        let Some(text) = name.to_str() else {
            return Err(ContainmentError::refused(Refusal::InvalidComponent));
        };
        validate_component(text)?;
        components.push(text);
    }
    if components.is_empty() {
        return Err(ContainmentError::refused(Refusal::NotRelative));
    }
    Ok(components)
}

/// Validate one single component string. Platform-specific rules live in
/// the backends; these are the shared ones.
fn validate_component(text: &str) -> Result<(), ContainmentError> {
    if text.is_empty()
        || text == "."
        || text == ".."
        || text.contains('/')
        || text.contains('\\')
        || text.contains(':')
        || text.contains('\0')
    {
        return Err(ContainmentError::refused(Refusal::InvalidComponent));
    }
    platform::validate_platform_component(text)
}

/// A contained directory handle with its resolution chain pinned open.
///
/// Entries enumerate without following anything; opening children re-enters
/// the validated component walk from this handle.
pub struct ContainedDir {
    inner: platform::DirHandle,
}

/// A file type classification made without following links.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum EntryKind {
    File,
    Directory,
    Symlink,
    Other,
}

/// One directory entry as observed without following links.
#[derive(Clone, Debug)]
pub struct ContainedEntry {
    pub name: String,
    pub kind: EntryKind,
}

/// An authorized root: a directory handle acquired by the caller after it
/// proves authority for the root path.
pub struct ContainedRoot {
    inner: platform::RootHandle,
}

impl ContainedRoot {
    /// Acquire the root directory handle. The root path itself may resolve
    /// through links — it is the trusted anchor the caller authorized — but
    /// everything beneath it resolves through the handle chain.
    pub fn open(path: &Path) -> io::Result<ContainedRoot> {
        platform::RootHandle::open(path).map(|inner| ContainedRoot { inner })
    }

    /// Open a regular file for reading. Links are always rejected, in every
    /// component including the final one.
    pub fn open_file(&self, relative: &Path) -> Result<std::fs::File, ContainmentError> {
        let components = validate_components(relative)?;
        self.inner.open_file(&components)
    }

    /// Open a directory under the given link policy, returning a handle the
    /// caller can enumerate or chain from. The returned handle keeps the
    /// root chain pinned for its lifetime.
    pub fn open_dir(
        &self,
        relative: &Path,
        policy: LinkPolicy,
    ) -> Result<ContainedDir, ContainmentError> {
        let components = validate_components(relative)?;
        let inner = self.inner.open_dir(&components, policy)?;
        Ok(ContainedDir { inner })
    }

    /// Open a regular file for reading, following links that resolve
    /// inside the root. Escaping links refuse; this is the race-free
    /// equivalent of the realpath-and-read pattern because the link chain
    /// resolves through handles, not strings.
    pub fn open_file_follow_contained(
        &self,
        relative: &Path,
    ) -> Result<std::fs::File, ContainmentError> {
        let components = validate_components(relative)?;
        self.inner.open_file_follow_contained(&components)
    }

    /// Metadata of the target examined as itself: the final component is
    /// never followed, so a link reports its own link metadata.
    pub fn stat_no_follow(&self, relative: &Path) -> Result<std::fs::Metadata, ContainmentError> {
        let components = validate_components(relative)?;
        self.inner.stat_no_follow(&components)
    }

    /// Open the root itself as a contained directory.
    pub fn root_dir(&self) -> Result<ContainedDir, ContainmentError> {
        let inner = self.inner.open_root_dir()?;
        Ok(ContainedDir { inner })
    }

    /// Open an existing regular file for writing. The handle is NOT
    /// truncated at open: callers performing fenced writes must compare
    /// metadata first and only then truncate or overwrite through the same
    /// handle. Links are always rejected, in every component including the
    /// final one.
    pub fn open_file_write(&self, relative: &Path) -> Result<std::fs::File, ContainmentError> {
        let components = validate_components(relative)?;
        self.inner.open_file_write(&components)
    }

    /// Create a new regular file exclusively, failing when anything —
    /// including a link — already exists at the final component. Parent
    /// components are walked with the reject policy.
    pub fn create_file_new(&self, relative: &Path) -> Result<std::fs::File, ContainmentError> {
        let components = validate_components(relative)?;
        self.inner.create_file_new(&components)
    }

    /// Create a directory. With `recursive`, missing intermediate
    /// components are created as needed and an already-existing final
    /// directory is success; otherwise exactly the final component is
    /// created and existing or missing parents fail. Links are rejected in
    /// every walked component.
    pub fn create_dir(&self, relative: &Path, recursive: bool) -> Result<(), ContainmentError> {
        let components = validate_components(relative)?;
        self.inner.create_dir(&components, recursive)
    }

    /// Remove a file or link. Directories fail; use `remove_dir` or
    /// `remove_dir_all` for those. The final component is never followed:
    /// a link at the target is unlinked as a link, never traversed.
    pub fn remove_file(&self, relative: &Path) -> Result<(), ContainmentError> {
        let components = validate_components(relative)?;
        self.inner.remove_file(&components)
    }

    /// Remove an empty directory. Links are rejected including the final
    /// component: a link is never treated as a directory.
    pub fn remove_dir(&self, relative: &Path) -> Result<(), ContainmentError> {
        let components = validate_components(relative)?;
        self.inner.remove_dir(&components)
    }

    /// Remove a directory tree. Descent happens through pinned directory
    /// handles, never by revalidated pathnames, so a racing rename inside
    /// the tree cannot redirect deletion outside the root. Links inside
    /// the tree are unlinked as entries, never followed; a link at the
    /// target itself is refused rather than treated as a directory.
    pub fn remove_dir_all(&self, relative: &Path) -> Result<(), ContainmentError> {
        let components = validate_components(relative)?;
        self.inner.remove_dir_all(&components)
    }

    /// Rename within the root with platform replace semantics. Both parent
    /// chains resolve through pinned handles, so neither endpoint can be
    /// redirected outside the root; links are rejected in every walked
    /// component including both final components — renaming a link itself,
    /// or replacing one, is refused.
    pub fn rename(&self, from: &Path, to: &Path) -> Result<(), ContainmentError> {
        let from_components = validate_components(from)?;
        let to_components = validate_components(to)?;
        self.inner.rename(&from_components, &to_components)
    }

    /// Atomically move beneath the pinned root. The destination must not
    /// exist, including an empty directory or a dangling symlink.
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    pub fn move_no_replace(&self, from: &Path, to: &Path) -> Result<(), ContainmentError> {
        self.inner
            .rename_checked(&validate_components(from)?, &validate_components(to)?, true)
    }
}

impl ContainedDir {
    /// Enumerate entries without following links. Names are validated as
    /// single components; entries whose names cannot be represented are
    /// skipped rather than failing the listing.
    pub fn entries(&self) -> io::Result<Vec<ContainedEntry>> {
        self.inner.entries()
    }

    /// Open a child directory by a single component name.
    pub fn open_child_dir(
        &self,
        name: &str,
        policy: LinkPolicy,
    ) -> Result<ContainedDir, ContainmentError> {
        validate_component(name)?;
        let inner = self.inner.open_child_dir(name, policy)?;
        Ok(ContainedDir { inner })
    }

    /// Metadata of this directory, taken from the pinned handle.
    pub fn metadata(&self) -> io::Result<std::fs::Metadata> {
        self.inner.dir_metadata()
    }

    /// Open a child regular file by a single component name. Links are
    /// always rejected.
    pub fn open_child_file(&self, name: &str) -> Result<std::fs::File, ContainmentError> {
        validate_component(name)?;
        self.inner.open_child_file(name)
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;

    #[test]
    fn accepts_only_nonempty_relative_paths_without_parent_components() {
        assert!(is_normal_relative_path(Path::new("folder/file")));
        assert!(!is_normal_relative_path(Path::new("")));
        assert!(!is_normal_relative_path(Path::new("../file")));
        assert!(!is_normal_relative_path(Path::new("folder/../file")));
        assert!(!is_normal_relative_path(Path::new("/file")));
    }

    #[test]
    fn lexical_validation_rejects_hostile_components() {
        // Note: `with\separator` is not hostile as a Path on Windows — the
        // separator splits it into two normal components. Single components
        // carrying separators are rejected at the child-open boundary.
        for hostile in [
            "../escape",
            "a/../../escape",
            "a/:b",
            "a/b:c",
            "\0",
            "a/b\0c",
        ] {
            let path = Path::new(hostile);
            if is_normal_relative_path(path) {
                assert!(
                    validate_components(path).is_err(),
                    "hostile component accepted: {hostile}"
                );
            }
        }
        assert!(validate_components(Path::new("a/normal/path")).is_ok());
    }
}
