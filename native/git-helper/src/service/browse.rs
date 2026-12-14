//! Bounded absolute host-directory browsing for folder pickers.
use crate::protocol::NativeHostDirectoryEntry;
use std::collections::HashSet;
use std::io;
use std::path::Path;
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::time::{Duration, Instant};

const DRIVE_LIST_PATH: &str = "::drives::";
const MAX_ENTRIES: usize = 4_000;
const MAX_SYMLINK_WORKERS: usize = 8;

pub(super) fn list(
    requested_path: &str,
    timeout_ms: u64,
) -> io::Result<(Vec<NativeHostDirectoryEntry>, bool)> {
    if requested_path == DRIVE_LIST_PATH {
        return Ok((drive_roots(), false));
    }
    let target = Path::new(requested_path);
    if !target.is_absolute() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "Host directory path must be absolute.",
        ));
    }
    if !target.metadata()?.is_dir() {
        return Err(io::Error::other("Not a directory."));
    }

    let started = Instant::now();
    let timeout = Duration::from_millis(timeout_ms);
    let mut dirents = Vec::with_capacity(MAX_ENTRIES + 1);
    for entry in std::fs::read_dir(target)? {
        if started.elapsed() >= timeout {
            return Err(io::Error::new(
                io::ErrorKind::TimedOut,
                "browseHostDirectory timed out",
            ));
        }
        dirents.push(entry?);
        if dirents.len() > MAX_ENTRIES {
            break;
        }
    }
    let truncated = dirents.len() > MAX_ENTRIES;
    dirents.truncate(MAX_ENTRIES);

    let symlinks: Vec<usize> = dirents
        .iter()
        .enumerate()
        .filter_map(|(index, entry)| {
            entry
                .file_type()
                .is_ok_and(|kind| kind.is_symlink())
                .then_some(index)
        })
        .collect();
    let symlink_directories = resolve_symlink_directories(&dirents, &symlinks, started, timeout)?;

    let entries = dirents
        .iter()
        .enumerate()
        .map(|(index, entry)| {
            let name = entry.file_name().to_string_lossy().into_owned();
            let is_directory = entry.file_type().is_ok_and(|kind| kind.is_dir())
                || symlink_directories.contains(&index);
            NativeHostDirectoryEntry {
                path: target
                    .join(entry.file_name())
                    .to_string_lossy()
                    .into_owned(),
                name,
                entry_type: if is_directory { "directory" } else { "file" }.to_owned(),
            }
        })
        .collect();
    Ok((entries, truncated))
}

fn resolve_symlink_directories(
    dirents: &[std::fs::DirEntry],
    symlinks: &[usize],
    started: Instant,
    timeout: Duration,
) -> io::Result<HashSet<usize>> {
    if symlinks.is_empty() {
        return Ok(HashSet::new());
    }
    let worker_count = std::thread::available_parallelism()
        .map_or(1, |count| count.get())
        .clamp(1, MAX_SYMLINK_WORKERS)
        .min(symlinks.len());
    let next = AtomicUsize::new(0);
    let timed_out = AtomicBool::new(false);
    let directories = Mutex::new(HashSet::new());
    std::thread::scope(|scope| {
        for _ in 0..worker_count {
            scope.spawn(|| {
                loop {
                    let position = next.fetch_add(1, Ordering::Relaxed);
                    let Some(index) = symlinks.get(position).copied() else {
                        break;
                    };
                    if started.elapsed() >= timeout {
                        timed_out.store(true, Ordering::Relaxed);
                        break;
                    }
                    if dirents[index]
                        .path()
                        .metadata()
                        .is_ok_and(|metadata| metadata.is_dir())
                    {
                        directories
                            .lock()
                            .unwrap_or_else(|poisoned| poisoned.into_inner())
                            .insert(index);
                    }
                }
            });
        }
    });
    if timed_out.load(Ordering::Relaxed) || started.elapsed() >= timeout {
        return Err(io::Error::new(
            io::ErrorKind::TimedOut,
            "browseHostDirectory timed out",
        ));
    }
    Ok(directories
        .into_inner()
        .unwrap_or_else(|poisoned| poisoned.into_inner()))
}

fn drive_roots() -> Vec<NativeHostDirectoryEntry> {
    #[cfg(windows)]
    {
        (b'A'..=b'Z')
            .filter_map(|letter| {
                let name = format!("{}:", char::from(letter));
                let path = format!("{name}\\");
                Path::new(&path)
                    .metadata()
                    .is_ok_and(|metadata| metadata.is_dir())
                    .then_some(NativeHostDirectoryEntry {
                        path,
                        name,
                        entry_type: "directory".to_owned(),
                    })
            })
            .collect()
    }
    #[cfg(not(windows))]
    {
        Vec::new()
    }
}

#[cfg(test)]
#[allow(clippy::panic)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn includes_hidden_entries_and_classifies_symlink_directories() -> io::Result<()> {
        let temp = tempfile::tempdir()?;
        fs::create_dir(temp.path().join("folder"))?;
        fs::write(temp.path().join(".hidden"), "hidden")?;
        fs::write(temp.path().join("file.txt"), "file")?;
        #[cfg(unix)]
        std::os::unix::fs::symlink(temp.path().join("folder"), temp.path().join("linked"))?;
        let (entries, truncated) = list(
            temp.path()
                .to_str()
                .ok_or_else(|| io::Error::other("non-UTF8 test path"))?,
            10_000,
        )?;
        assert!(!truncated);
        let entry = |name: &str| entries.iter().find(|entry| entry.name == name);
        assert_eq!(
            entry(".hidden").map(|entry| entry.entry_type.as_str()),
            Some("file")
        );
        assert_eq!(
            entry("folder").map(|entry| entry.entry_type.as_str()),
            Some("directory")
        );
        #[cfg(unix)]
        assert_eq!(
            entry("linked").map(|entry| entry.entry_type.as_str()),
            Some("directory")
        );
        Ok(())
    }

    #[test]
    fn rejects_files_and_caps_large_directories() -> io::Result<()> {
        let temp = tempfile::tempdir()?;
        let file = temp.path().join("file");
        fs::write(&file, "x")?;
        assert_eq!(
            list(
                file.to_str()
                    .ok_or_else(|| io::Error::other("non-UTF8 test path"))?,
                10_000
            )
            .err()
            .ok_or_else(|| io::Error::other("accepted file as directory"))?
            .to_string(),
            "Not a directory."
        );
        for index in 0..=MAX_ENTRIES {
            fs::write(temp.path().join(format!("entry-{index}")), [])?;
        }
        let (entries, truncated) = list(
            temp.path()
                .to_str()
                .ok_or_else(|| io::Error::other("non-UTF8 test path"))?,
            20_000,
        )?;
        assert!(truncated);
        assert_eq!(entries.len(), MAX_ENTRIES);
        Ok(())
    }

    #[cfg(not(windows))]
    #[test]
    fn drive_list_is_empty_on_non_windows() -> io::Result<()> {
        assert!(list(DRIVE_LIST_PATH, 10_000)?.0.is_empty());
        Ok(())
    }
}
