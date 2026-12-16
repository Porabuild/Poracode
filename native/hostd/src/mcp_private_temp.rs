//! Private one-shot helper for creating MCP configuration staging files.
//!
//! The caller supplies only an existing parent directory. The basename is
//! always generated here, and Windows installs a protected owner-only DACL as
//! part of CREATE_NEW before the file can contain configuration bytes.

use std::{
    io::{self, Read, Write},
    path::{Path, PathBuf},
};

const MAX_REQUEST_BYTES: u64 = 16 * 1024;
#[cfg(windows)]
const MAX_WINDOWS_PATH_UNITS: usize = 32_767;

/// Create a generated owner-only sibling staging file.
///
/// This operation is intentionally available only on Windows: POSIX callers
/// already create these files with mode 0600 directly in TypeScript.
pub fn create_private_temp(parent: &Path) -> io::Result<PathBuf> {
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        use std::path::Component;

        if !parent.is_absolute()
            || parent.as_os_str().encode_wide().count() > MAX_WINDOWS_PATH_UNITS
        {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "Expected an absolute MCP configuration directory.",
            ));
        }
        if parent
            .components()
            .any(|component| matches!(component, Component::CurDir | Component::ParentDir))
        {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "MCP configuration directory must be normalized.",
            ));
        }
        reject_reparse_ancestors(parent)?;
        let canonical = parent.canonicalize()?;
        if !canonical.is_dir() {
            return Err(io::Error::new(
                io::ErrorKind::NotADirectory,
                "MCP configuration parent is not a directory.",
            ));
        }
        reject_reparse_ancestors(&canonical)?;

        let temp = crate::windows_file::create_owner_only_temp(&canonical)?;
        let path = temp.into_path();
        if path.parent() != Some(canonical.as_path()) {
            let _ = std::fs::remove_file(&path);
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "Protected MCP staging file escaped its verified directory.",
            ));
        }
        Ok(path)
    }
    #[cfg(not(windows))]
    {
        let _ = parent;
        Err(io::Error::new(
            io::ErrorKind::Unsupported,
            "Protected MCP staging helper is only available on Windows.",
        ))
    }
}

#[cfg(windows)]
fn reject_reparse_ancestors(path: &Path) -> io::Result<()> {
    use std::os::windows::fs::MetadataExt;
    use windows::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT;

    let mut current = path;
    loop {
        let metadata = std::fs::symlink_metadata(current)?;
        if metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT.0 != 0 {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "MCP configuration directory traverses a reparse point.",
            ));
        }
        let Some(parent) = current.parent() else {
            break;
        };
        if parent == current {
            break;
        }
        current = parent;
    }
    Ok(())
}

/// Private hostd stdio mode. Input is exactly one JSON object containing only
/// `parent`; output is one JSON object containing the generated `path`.
pub fn serve() -> Result<(), String> {
    let mut input = Vec::new();
    io::stdin()
        .take(MAX_REQUEST_BYTES + 1)
        .read_to_end(&mut input)
        .map_err(|_| "Could not read protected MCP staging request.".to_owned())?;
    if input.len() as u64 > MAX_REQUEST_BYTES {
        return Err("Protected MCP staging request exceeded its limit.".to_owned());
    }
    let request: serde_json::Value = serde_json::from_slice(&input)
        .map_err(|_| "Invalid protected MCP staging request.".to_owned())?;
    let object = request
        .as_object()
        .filter(|object| object.len() == 1)
        .ok_or_else(|| "Invalid protected MCP staging request.".to_owned())?;
    let parent = object
        .get("parent")
        .and_then(serde_json::Value::as_str)
        .filter(|parent| !parent.is_empty())
        .ok_or_else(|| "Invalid protected MCP staging parent.".to_owned())?;
    let path = create_private_temp(Path::new(parent))
        .map_err(|_| "Could not create protected MCP staging file.".to_owned())?;
    let reply = serde_json::json!({"path":path});
    let stdout = io::stdout();
    let mut output = stdout.lock();
    serde_json::to_writer(&mut output, &reply)
        .map_err(|_| "Could not encode protected MCP staging response.".to_owned())?;
    output
        .write_all(b"\n")
        .and_then(|()| output.flush())
        .map_err(|_| "Could not write protected MCP staging response.".to_owned())
}

#[cfg(all(test, windows))]
mod windows_tests {
    use super::*;
    use std::{fs, os::windows::fs::OpenOptionsExt};
    use windows::Win32::Storage::FileSystem::READ_CONTROL;

    #[test]
    fn unicode_parent_gets_generated_owner_only_temp_and_cleanup() -> io::Result<()> {
        let root = tempfile::tempdir()?;
        let parent = root.path().join("mcp-配置-🦀");
        fs::create_dir(&parent)?;
        let canonical = parent.canonicalize()?;

        let path = create_private_temp(&parent)?;
        assert_eq!(path.parent(), Some(canonical.as_path()));
        let basename = path
            .file_name()
            .and_then(|name| name.to_str())
            .unwrap_or("");
        assert!(basename.starts_with(".poracode-private-"));
        assert!(basename.ends_with(".tmp"));
        assert_eq!(fs::metadata(&path)?.len(), 0);
        let file = std::fs::OpenOptions::new()
            .read(true)
            .access_mode(READ_CONTROL.0)
            .open(&path)?;
        crate::windows_file::tests::assert_private_acl(&file)?;

        fs::remove_file(path)?;
        assert_eq!(fs::read_dir(parent)?.count(), 0);
        Ok(())
    }

    #[test]
    fn malformed_parents_are_rejected() -> io::Result<()> {
        let root = tempfile::tempdir()?;
        let file = root.path().join("not-a-directory");
        fs::write(&file, b"")?;
        assert!(create_private_temp(Path::new("relative")).is_err());
        assert!(create_private_temp(&root.path().join("..").join("temp")).is_err());
        assert!(create_private_temp(&file).is_err());
        Ok(())
    }

    #[test]
    fn reparse_point_parent_is_rejected_when_symlinks_are_available() -> io::Result<()> {
        use std::os::windows::fs::symlink_dir;

        let root = tempfile::tempdir()?;
        let target = root.path().join("target");
        let link = root.path().join("link");
        fs::create_dir(&target)?;
        if let Err(error) = symlink_dir(&target, &link) {
            // CI images without Developer Mode may deny unprivileged symlink
            // creation; malformed-parent cases still exercise the safe path.
            if matches!(
                error.kind(),
                io::ErrorKind::PermissionDenied | io::ErrorKind::Unsupported
            ) {
                return Ok(());
            }
            return Err(error);
        }
        assert_eq!(
            create_private_temp(&link).err().map(|error| error.kind()),
            Some(io::ErrorKind::PermissionDenied)
        );
        assert_eq!(fs::read_dir(target)?.count(), 0);
        Ok(())
    }
}
