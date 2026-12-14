//! Settings document reads and atomic replacement owned by the managed host.
use serde_json::{Value, json};
use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::thread;
use std::time::Duration;
use uuid::Uuid;

const RENAME_RETRIES: usize = 5;
const RENAME_RETRY_DELAY: Duration = Duration::from_millis(10);

struct TempFileGuard {
    path: PathBuf,
    created: bool,
    committed: bool,
}

impl Drop for TempFileGuard {
    fn drop(&mut self) {
        if self.created && !self.committed {
            let _ = fs::remove_file(&self.path);
        }
    }
}

/// Dispatch `host.settings.*`; the settings path is always derived from the
/// already-owned profile root and is never accepted from the IPC request.
pub fn dispatch(root: &Path, op: &str, params: &Value) -> Result<Value, String> {
    match op {
        "host.settings.read" => Ok(json!({"contents": read_settings(root)?})),
        "host.settings.replace" => replace_settings(root, params),
        _ => Err(format!("unknown managed settings operation: {op}")),
    }
}

fn settings_path(root: &Path) -> PathBuf {
    root.join("settings.json")
}

fn read_settings(root: &Path) -> Result<Option<String>, String> {
    let path = settings_path(root);
    match fs::symlink_metadata(&path) {
        Ok(metadata) if metadata.file_type().is_symlink() || !metadata.is_file() => {
            Err("Managed settings path is not a regular file".into())
        }
        Ok(_) => fs::read_to_string(path)
            .map(Some)
            .map_err(|error| format!("Cannot read managed settings document: {error}")),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(format!("Cannot inspect managed settings document: {error}")),
    }
}

fn replace_settings(root: &Path, params: &Value) -> Result<Value, String> {
    let contents = params
        .get("contents")
        .and_then(Value::as_str)
        .ok_or("managed settings contents are required")?;
    let expected = match params.get("expectedContents") {
        Some(Value::Null) => None,
        Some(Value::String(value)) => Some(value.as_str()),
        _ => return Err("managed settings baseline is required".into()),
    };
    let target = settings_path(root);
    if read_settings(root)?.as_deref() != expected {
        return Ok(json!({"ok":false,"reason":"baseline_mismatch"}));
    }

    let temporary = root.join(format!("settings.json.{}.tmp", Uuid::new_v4().simple()));
    let mut cleanup = TempFileGuard {
        path: temporary.clone(),
        created: false,
        committed: false,
    };
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options
        .open(&temporary)
        .map_err(|error| format!("Cannot create managed settings temp file: {error}"))?;
    cleanup.created = true;
    file.write_all(contents.as_bytes())
        .map_err(|error| format!("Cannot write managed settings document: {error}"))?;
    file.sync_all()
        .map_err(|error| format!("Cannot sync managed settings document: {error}"))?;
    drop(file);

    for attempt in 0..=RENAME_RETRIES {
        // Recheck directly before every replacement attempt so an external
        // edit cannot be overwritten after a transient rename refusal.
        if read_settings(root)?.as_deref() != expected {
            return Ok(json!({"ok":false,"reason":"baseline_mismatch"}));
        }
        match fs::rename(&temporary, &target) {
            Ok(()) => break,
            Err(error) if retryable_rename(&error) && attempt < RENAME_RETRIES => {
                thread::sleep(RENAME_RETRY_DELAY);
            }
            Err(error) => return Err(format!("Cannot replace managed settings document: {error}")),
        }
    }
    cleanup.committed = true;

    #[cfg(unix)]
    let directory_sync_error = File::open(root)
        .and_then(|directory| directory.sync_all())
        .err()
        .map(|error| error.to_string());
    #[cfg(not(unix))]
    let directory_sync_error: Option<String> = None;

    Ok(match directory_sync_error {
        Some(error) => json!({"ok":true,"directorySyncError":error}),
        None => json!({"ok":true}),
    })
}

fn retryable_rename(error: &std::io::Error) -> bool {
    #[cfg(windows)]
    {
        matches!(error.raw_os_error(), Some(5 | 32 | 33))
            || matches!(error.kind(), std::io::ErrorKind::PermissionDenied)
    }
    #[cfg(unix)]
    {
        matches!(error.raw_os_error(), Some(1 | 13 | 16))
    }
    #[cfg(not(any(unix, windows)))]
    {
        let _ = error;
        false
    }
}

#[cfg(test)]
mod tests {
    use super::dispatch;
    use serde_json::json;
    use std::fs;

    #[test]
    fn reads_missing_and_existing_settings_from_the_profile_root()
    -> Result<(), Box<dyn std::error::Error>> {
        let directory = tempfile::tempdir()?;
        assert_eq!(
            dispatch(directory.path(), "host.settings.read", &json!({}))?,
            json!({"contents":null})
        );
        fs::write(
            directory.path().join("settings.json"),
            "{\"themeMode\":\"light\"}\n",
        )?;
        assert_eq!(
            dispatch(directory.path(), "host.settings.read", &json!({}))?,
            json!({"contents":"{\"themeMode\":\"light\"}\n"})
        );
        Ok(())
    }

    #[test]
    fn atomically_replaces_a_matching_baseline_and_uses_private_permissions()
    -> Result<(), Box<dyn std::error::Error>> {
        let directory = tempfile::tempdir()?;
        fs::write(directory.path().join("settings.json"), "old\n")?;
        let result = dispatch(
            directory.path(),
            "host.settings.replace",
            &json!({"expectedContents":"old\n","contents":"new\n"}),
        )?;
        assert_eq!(result, json!({"ok":true}));
        assert_eq!(
            fs::read_to_string(directory.path().join("settings.json"))?,
            "new\n"
        );
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(directory.path().join("settings.json"))?
                .permissions()
                .mode()
                & 0o777;
            assert_eq!(mode, 0o600);
        }
        Ok(())
    }

    #[test]
    fn refuses_a_changed_baseline_without_mutating_the_file_or_leaving_temp_files()
    -> Result<(), Box<dyn std::error::Error>> {
        let directory = tempfile::tempdir()?;
        fs::write(directory.path().join("settings.json"), "external\n")?;
        assert_eq!(
            dispatch(
                directory.path(),
                "host.settings.replace",
                &json!({"expectedContents":"old\n","contents":"new\n"}),
            )?,
            json!({"ok":false,"reason":"baseline_mismatch"})
        );
        assert_eq!(
            fs::read_to_string(directory.path().join("settings.json"))?,
            "external\n"
        );
        let entries: Vec<_> = fs::read_dir(directory.path())?
            .map(|entry| entry.map(|entry| entry.file_name()))
            .collect::<Result<_, _>>()?;
        assert_eq!(entries, vec!["settings.json"]);
        Ok(())
    }

    #[test]
    fn creates_a_missing_document_only_for_a_null_baseline()
    -> Result<(), Box<dyn std::error::Error>> {
        let directory = tempfile::tempdir()?;
        assert_eq!(
            dispatch(
                directory.path(),
                "host.settings.replace",
                &json!({"expectedContents":null,"contents":"new\n"}),
            )?,
            json!({"ok":true})
        );
        assert_eq!(
            fs::read_to_string(directory.path().join("settings.json"))?,
            "new\n"
        );
        Ok(())
    }
}
