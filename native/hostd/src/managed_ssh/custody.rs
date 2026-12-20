use std::path::{Path, PathBuf};

const MISSING: &str = "The environment credential is not configured.";

pub(crate) fn identity_path(reference: Option<&str>) -> Result<Option<PathBuf>, String> {
    if reference.is_none_or(|reference| reference == "system") {
        return Ok(None);
    }
    let home = std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" })
        .filter(|home| !home.is_empty())
        .map(PathBuf::from)
        .filter(|home| home.is_absolute())
        .ok_or(MISSING)?;
    resolve_in_home(reference, &home)
}

fn resolve_in_home(reference: Option<&str>, home: &Path) -> Result<Option<PathBuf>, String> {
    let Some(reference) = reference.filter(|reference| *reference != "system") else {
        return Ok(None);
    };
    let slot = reference
        .strip_prefix("file:")
        .filter(|slot| {
            (1..=128).contains(&slot.len())
                && slot.as_bytes()[0].is_ascii_alphanumeric()
                && slot
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
                && !slot.contains("..")
        })
        .ok_or(MISSING)?;
    Ok(Some(home.join(".ssh").join(slot)))
}

pub(crate) fn verify_readable(reference: Option<&str>) -> Result<(), String> {
    let Some(path) = identity_path(reference)? else {
        return Ok(());
    };
    verify_file(&path)
}

fn verify_file(path: &Path) -> Result<(), String> {
    if !std::fs::symlink_metadata(path).is_ok_and(|metadata| metadata.is_file()) {
        return Err(MISSING.to_owned());
    }
    let file = std::fs::File::open(path).map_err(|_| MISSING)?;
    if !file.metadata().is_ok_and(|metadata| metadata.is_file()) {
        return Err(MISSING.to_owned());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolves_only_readable_regular_slots_in_the_host_home()
    -> Result<(), Box<dyn std::error::Error>> {
        let home = tempfile::tempdir()?;
        let ssh = home.path().join(".ssh");
        std::fs::create_dir(&ssh)?;
        std::fs::write(ssh.join("work-key"), b"synthetic fixture")?;
        std::fs::create_dir(ssh.join("directory"))?;
        assert_eq!(resolve_in_home(None, home.path())?, None);
        assert_eq!(resolve_in_home(Some("system"), home.path())?, None);
        assert_eq!(
            resolve_in_home(Some("file:work-key"), home.path())?,
            Some(ssh.join("work-key"))
        );
        verify_file(&ssh.join("work-key"))?;
        assert!(verify_file(&ssh.join("missing")).is_err());
        assert!(verify_file(&ssh.join("directory")).is_err());
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(ssh.join("work-key"), ssh.join("redirect"))?;
            assert!(verify_file(&ssh.join("redirect")).is_err());
        }
        for reference in [
            "agent:default",
            "file:../key",
            "file:..",
            "file:",
            "file:.hidden",
            "file:a/b",
            "file:a\\b",
            "file:a..b",
        ] {
            assert_eq!(
                resolve_in_home(Some(reference), home.path())
                    .err()
                    .as_deref(),
                Some(MISSING)
            );
        }
        let long = format!("file:{}", "a".repeat(129));
        assert!(resolve_in_home(Some(&long), home.path()).is_err());
        Ok(())
    }
}
