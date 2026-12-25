use std::io::{self, Write};
use std::path::Path;

/// Replace `to` with `from`, waiting out a brief lock on either file.
pub(crate) fn rename(from: &Path, to: &Path) -> io::Result<()> {
    retry_locked(|| std::fs::rename(from, to))
}

/// Antivirus and search indexing open a new file for a moment, and Windows
/// refuses to replace a file that is open. Other systems have no such lock.
pub(crate) fn retry_locked(mut replace: impl FnMut() -> io::Result<()>) -> io::Result<()> {
    for delay_ms in [10, 20, 40, 80, 160] {
        match replace() {
            // Access denied, sharing violation, lock violation.
            Err(error) if cfg!(windows) && matches!(error.raw_os_error(), Some(5 | 32 | 33)) => {
                std::thread::sleep(std::time::Duration::from_millis(delay_ms));
            }
            result => return result,
        }
    }
    replace()
}

/// Publish a complete private record without ever opening the destination
/// for writing. A failed write leaves the previous record intact.
pub(crate) fn replace(path: &Path, text: &str) -> io::Result<()> {
    replace_guarded(path, text, || Ok(()))
}

/// [`replace`], abandoned when `guard` fails after the new content is on disk
/// and right before it takes the destination's place.
pub(crate) fn replace_guarded(
    path: &Path,
    text: &str,
    guard: impl FnOnce() -> io::Result<()>,
) -> io::Result<()> {
    let parent = path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or(Path::new("."));
    std::fs::create_dir_all(parent)?;
    #[cfg(windows)]
    {
        let mut temp = crate::windows_file::create_owner_only_temp(parent)?;
        temp.file_mut().write_all(text.as_bytes())?;
        temp.file_mut().sync_all()?;
        guard()?;
        temp.replace(path)
    }
    #[cfg(not(windows))]
    {
        let mut file = tempfile::NamedTempFile::new_in(parent)?;
        file.write_all(text.as_bytes())?;
        file.as_file().sync_all()?;
        guard()?;
        file.persist(path).map_err(|error| error.error)?;
        Ok(())
    }
}
