//! Reads and private, atomic writes of files that may hold secrets.

use std::fs;
use std::io::{self, Read as _, Write as _};
use std::path::Path;

use super::super::MAX_CONFIG_BYTES;

/// Restricts a path this module just created to its owner, on a filesystem the
/// host cannot restrict itself. Takes the path and the POSIX mode.
pub(super) type Confine = dyn Fn(&Path, &str) -> Result<(), String>;

const CHANGED: &str = "Native MCP configuration changed; refresh before retrying";

/// A link anywhere on the path could send the write somewhere else.
pub(super) fn reject_links(path: &Path) -> Result<(), String> {
    for current in path.ancestors() {
        if fs::symlink_metadata(current).is_ok_and(|found| found.file_type().is_symlink()) {
            return Err("Native MCP setup does not replace symbolic links".to_owned());
        }
    }
    Ok(())
}

/// The file's text, or `None` when there is no file.
pub(super) fn read_optional(path: &Path) -> Result<Option<String>, String> {
    let unreadable = |error: io::Error| format!("Cannot read native MCP configuration: {error}");
    match fs::metadata(path) {
        Ok(found) if found.is_file() => {}
        Ok(_) => return Err("Native MCP configuration is not a file".to_owned()),
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(unreadable(error)),
    }
    let mut bytes = Vec::new();
    fs::File::open(path)
        .map_err(unreadable)?
        .take(MAX_CONFIG_BYTES as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(unreadable)?;
    if bytes.len() > MAX_CONFIG_BYTES {
        return Err("Native MCP configuration is too large".to_owned());
    }
    String::from_utf8(bytes)
        .map(Some)
        .map_err(|_| "Native MCP configuration is not UTF-8".to_owned())
}

fn create_private_directories(path: &Path) -> io::Result<()> {
    let mut builder = fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
    builder.create(path)
}

/// Replace `path` with `text`, only while it still holds `expected`. The new
/// file is private before it receives any content.
pub(super) fn write(
    path: &Path,
    text: &str,
    expected: Option<&str>,
    confine: Option<&Confine>,
) -> Result<(), String> {
    let failed = |error: io::Error| format!("Cannot write native MCP configuration: {error}");
    let unchanged = || {
        reject_links(path).map_err(io::Error::other)?;
        match read_optional(path).map_err(io::Error::other)? {
            current if current.as_deref() == expected => Ok(()),
            _ => Err(io::Error::other(CHANGED)),
        }
    };
    reject_links(path)?;
    let parent = path
        .parent()
        .filter(|parent| !parent.as_os_str().is_empty())
        .ok_or_else(|| "Native MCP configuration has no folder".to_owned())?;
    let new_folder = !parent.is_dir();
    create_private_directories(parent).map_err(failed)?;
    let Some(confine) = confine else {
        return crate::private_file::replace_guarded(path, text, unchanged).map_err(failed);
    };
    if new_folder {
        confine(parent, "700")?;
    }
    let temp = parent.join(format!(".poracode-private-{}.tmp", uuid::Uuid::new_v4()));
    let written = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&temp)
        .map_err(failed)
        .and_then(|file| {
            drop(file);
            confine(&temp, "600")?;
            let mut file = fs::OpenOptions::new()
                .write(true)
                .open(&temp)
                .map_err(failed)?;
            file.write_all(text.as_bytes()).map_err(failed)?;
            file.sync_all().map_err(failed)?;
            drop(file);
            unchanged().map_err(failed)?;
            crate::private_file::rename(&temp, path).map_err(failed)
        });
    if written.is_err() {
        let _ = fs::remove_file(&temp);
    }
    written
}
