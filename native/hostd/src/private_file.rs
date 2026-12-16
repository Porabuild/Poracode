use std::io::{self, Write};
use std::path::Path;

/// Publish a complete private record without ever opening the destination
/// for writing. A failed write leaves the previous record intact.
pub(crate) fn replace(path: &Path, text: &str) -> io::Result<()> {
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
        temp.replace(path)
    }
    #[cfg(not(windows))]
    {
        let mut file = tempfile::NamedTempFile::new_in(parent)?;
        file.write_all(text.as_bytes())?;
        file.as_file().sync_all()?;
        file.persist(path).map_err(|error| error.error)?;
        Ok(())
    }
}
