//! The directory entries of a tree listing resolve through the shared
//! containment crate: every walk is handle-relative, so racing renames and
//! link swaps cannot redirect the listing outside the project root. This
//! replaces the former canonicalize-and-prefix check, which compared
//! strings against a path that could be rebound underneath the operation.
//!
//! Behavior preserved from the canonical implementation:
//! - contained directory links are reported as directories, escaping links
//!   and links to files as files;
//! - `has_children` probes for any non-`.git` child;
//! - `.git` entries are always skipped and entry paths stay lexical.
//!
//! One intentional tightening: a link chain that leaves the root and
//! re-enters it is now refused at the escape hop instead of being accepted
//! when the final canonical target happened to land inside the root.

use crate::protocol::NativeProjectTreeEntry;
use poracode_paths::{ContainedDir, ContainedRoot, EntryKind, LinkPolicy};
use std::io;
use std::path::Path;
use std::thread;
use std::time::{Duration, Instant};

const MAX_CHILD_WORKERS: usize = 8;

fn visible_children(dir: &ContainedDir) -> bool {
    let Ok(entries) = dir.entries() else {
        return false;
    };
    entries.iter().any(|entry| entry.name != ".git")
}

pub(super) fn list(
    root_path: &str,
    directory_path: &str,
    timeout_ms: u64,
) -> io::Result<Vec<NativeProjectTreeEntry>> {
    let start = Instant::now();
    let timeout = Duration::from_millis(timeout_ms);
    let normalized = directory_path.replace('\\', "/");
    let parts: Vec<&str> = normalized
        .split('/')
        .filter(|part| !part.is_empty() && *part != ".")
        .collect();
    if parts.contains(&"..") {
        return Err(io::Error::other("Path traversal is not allowed."));
    }
    let directory_path = parts.join("/");
    let root = ContainedRoot::open(Path::new(root_path))?;
    let directory = if directory_path.is_empty() {
        root.root_dir()
    } else {
        root.open_dir(Path::new(&directory_path), LinkPolicy::FollowContained)
    }
    .map_err(|error| match error {
        poracode_paths::ContainmentError::Refused(refusal) => io::Error::new(
            io::ErrorKind::PermissionDenied,
            format!("containment refused: {refusal}"),
        ),
        poracode_paths::ContainmentError::Io(error) => error,
    })?;

    let mut entries = Vec::new();
    for entry in directory.entries()? {
        if start.elapsed() >= timeout {
            return Err(io::Error::new(
                io::ErrorKind::TimedOut,
                "listTree timed out",
            ));
        }
        let name = entry.name;
        if name == ".git" {
            continue;
        }
        // Contained directory links resolve to directory handles; escaping
        // links and links to files degrade to plain file entries, matching
        // the canonical implementation's classification.
        let child_directory = match entry.kind {
            EntryKind::Directory | EntryKind::Symlink => directory
                .open_child_dir(&name, LinkPolicy::FollowContained)
                .ok(),
            EntryKind::File | EntryKind::Other => None,
        };
        let path = if directory_path.is_empty() {
            name.clone()
        } else {
            format!("{directory_path}/{name}")
        };
        entries.push((
            NativeProjectTreeEntry {
                path,
                name,
                entry_type: if child_directory.is_some() {
                    "directory"
                } else {
                    "file"
                }
                .into(),
                has_children: child_directory.as_ref().map(|_| false),
            },
            child_directory,
        ));
    }
    let mut directories: Vec<_> = entries
        .iter_mut()
        .filter(|(_, path)| path.is_some())
        .collect();
    if !directories.is_empty() {
        let chunk_size = directories.len().div_ceil(MAX_CHILD_WORKERS);
        thread::scope(|scope| -> io::Result<()> {
            for chunk in directories.chunks_mut(chunk_size) {
                thread::Builder::new().spawn_scoped(scope, || {
                    for (entry, path) in chunk {
                        if start.elapsed() >= timeout {
                            break;
                        }
                        entry.has_children = path.as_ref().map(visible_children);
                    }
                })?;
            }
            Ok(())
        })?;
    }
    if start.elapsed() >= timeout {
        return Err(io::Error::new(
            io::ErrorKind::TimedOut,
            "listTree timed out",
        ));
    }
    // Sort once in the host, using its locale and libuv's platform tie order.
    Ok(entries.into_iter().map(|(entry, _)| entry).collect())
}

#[cfg(test)]
#[allow(clippy::panic)]
mod tests {
    use super::*;

    #[test]
    fn rejects_traversal_before_accessing_root() {
        for path in ["..", "src/../file", "src\\..\\file"] {
            let result = list("/missing-root", path, 10_000);
            assert!(result.is_err_and(|error| error.to_string().contains("traversal")));
        }
    }
}
