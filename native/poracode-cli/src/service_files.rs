use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};

use sha2::{Digest, Sha256};

pub(crate) fn digest(bytes: &[u8]) -> String {
    crate::backup::hex_digest(Sha256::digest(bytes))
}

pub(crate) fn read_regular(path: &Path) -> Result<Vec<u8>, String> {
    const LIMIT: u64 = 16 * 1024;
    let mut options = fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        // Never block on a substituted FIFO or follow a replaced link.
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    let file = options.open(path).map_err(|error| error.to_string())?;
    let metadata = file.metadata().map_err(|error| error.to_string())?;
    if !metadata.is_file() || metadata.len() > LIMIT {
        return Err("service custody file is not a bounded regular file".into());
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        // SAFETY: geteuid has no arguments or preconditions.
        if metadata.nlink() != 1
            || metadata.uid() != unsafe { libc::geteuid() }
            || metadata.mode() & 0o022 != 0
        {
            return Err("service custody file has unsafe ownership or permissions".into());
        }
    }
    let mut bytes = Vec::new();
    file.take(LIMIT + 1)
        .read_to_end(&mut bytes)
        .map_err(|error| error.to_string())?;
    if bytes.len() as u64 != metadata.len() {
        return Err("service custody file changed while reading".into());
    }
    Ok(bytes)
}

pub(crate) fn profile_marker(prefix: &Path) -> Result<PathBuf, String> {
    let root: PathBuf = serde_json::from_slice(&read_regular(
        &prefix.join(".native-service-profile-v1.json"),
    )?)
    .map_err(|_| "Invalid service marker.")?;
    if !root.is_absolute()
        || crate::standalone::canonical_install_path(&root)? != root
        || root.starts_with(prefix)
        || prefix.starts_with(&root)
    {
        return Err("Invalid service profile.".into());
    }
    Ok(root)
}

pub(crate) fn create_file(path: &Path, contents: &[u8], private: bool) -> Result<(), String> {
    let mut options = fs::OpenOptions::new();
    options.create_new(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(if private { 0o600 } else { 0o644 });
    }
    #[cfg(not(unix))]
    let _ = private;
    let mut file = options.open(path).map_err(|error| error.to_string())?;
    file.write_all(contents)
        .and_then(|_| file.sync_all())
        .map_err(|error| error.to_string())
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::os::unix::fs::{PermissionsExt, symlink};
    #[test]
    fn rejects_aliases_shared_writers_and_oversized_records()
    -> Result<(), Box<dyn std::error::Error>> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("record");
        let alias = dir.path().join("alias");
        create_file(&path, b"record", true)?;
        assert_eq!(read_regular(&path)?, b"record");
        symlink(&path, &alias)?;
        assert!(read_regular(&alias).is_err());
        fs::remove_file(&alias)?;
        fs::hard_link(&path, &alias)?;
        assert!(read_regular(&path).is_err());
        fs::remove_file(&alias)?;
        fs::set_permissions(&path, fs::Permissions::from_mode(0o622))?;
        assert!(read_regular(&path).is_err());
        fs::set_permissions(&path, fs::Permissions::from_mode(0o600))?;
        fs::write(&path, vec![0; 16385])?;
        assert!(read_regular(&path).is_err());
        Ok(())
    }
}
