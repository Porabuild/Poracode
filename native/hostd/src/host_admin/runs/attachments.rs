//! Files a run attaches: checked when the run is prepared, then read and copied
//! into the thread's attachment storage at launch, only if still unchanged.

use std::fs::{self, File, Metadata};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::time::SystemTime;

use serde_json::{Value, json};

use super::*;

const TOO_LARGE: &str = "Run files exceed the 20 MiB total limit. Select fewer or smaller files.";

pub(super) struct Source {
    path: PathBuf,
    identity: Identity,
}

/// What must stay the same between preparation and launch.
#[derive(PartialEq)]
struct Identity {
    len: u64,
    modified: Option<SystemTime>,
    #[cfg(unix)]
    node: (u64, u64, i64, i64),
    #[cfg(not(unix))]
    created: Option<SystemTime>,
}

fn identity(info: &Metadata) -> Identity {
    Identity {
        len: info.len(),
        modified: info.modified().ok(),
        #[cfg(unix)]
        node: {
            use std::os::unix::fs::MetadataExt as _;
            (info.dev(), info.ino(), info.ctime(), info.ctime_nsec())
        },
        #[cfg(not(unix))]
        created: info.created().ok(),
    }
}

fn open(path: &Path) -> Result<(File, Metadata), String> {
    let link =
        fs::symlink_metadata(path).map_err(|_| "A selected run file was not found.".to_owned())?;
    if !link.is_file() {
        return Err("Run files must be regular files, not symlinks or directories.".to_owned());
    }
    let unreadable = |_| "A selected run file could not be read.".to_owned();
    let file = File::open(path).map_err(unreadable)?;
    let info = file.metadata().map_err(unreadable)?;
    if !info.is_file() || info.len() != link.len() {
        return Err("A run file changed during opening. Prepare the run again.".to_owned());
    }
    Ok((file, info))
}

pub(super) fn inspect(files: Option<&Value>) -> Result<Vec<Source>, String> {
    let files = files
        .and_then(Value::as_array)
        .map_or(&[][..], Vec::as_slice);
    if files.is_empty() || files.len() > HOST_RUN_MAX_FILES {
        return Err(format!(
            "Attach from 1 to {HOST_RUN_MAX_FILES} files per run."
        ));
    }
    let mut total = 0u64;
    let mut sources = Vec::with_capacity(files.len());
    for file in files {
        let raw = file.as_str().unwrap_or_default();
        let path = PathBuf::from(raw);
        if !path.is_absolute() || derive_location_from_path(raw)["kind"] == "wsl" {
            return Err(
                "Run files must be absolute native paths on this host; no WSL fallback was attempted."
                    .to_owned(),
            );
        }
        let (_, info) = open(&path)?;
        total = total.saturating_add(info.len());
        if total > HOST_RUN_MAX_FILE_BYTES {
            return Err(TOO_LARGE.to_owned());
        }
        sources.push(Source {
            path,
            identity: identity(&info),
        });
    }
    Ok(sources)
}

/// Copy the files into the thread's storage and return the prompt segments that
/// reference them.
pub(super) fn attach(
    sources: &[Source],
    attachments_root: &Path,
    thread_id: &str,
    prompt: &str,
    admit: &dyn Fn() -> Result<(), String>,
) -> Result<Vec<Value>, String> {
    let mut segments = vec![json!({ "kind": "text", "content": prompt })];
    let mut total = 0u64;
    for source in sources {
        admit()?;
        let (file, info) = open(&source.path)?;
        if identity(&info) != source.identity {
            return Err(
                "A selected run file changed after preparation. Prepare the run again.".to_owned(),
            );
        }
        total = total.saturating_add(info.len());
        if total > HOST_RUN_MAX_FILE_BYTES {
            return Err(TOO_LARGE.to_owned());
        }
        let mut bytes = Vec::new();
        // One byte past the prepared size shows a file that grew while reading.
        (&file)
            .take(info.len().saturating_add(1))
            .read_to_end(&mut bytes)
            .map_err(|_| "A selected run file could not be read.".to_owned())?;
        let unchanged = file
            .metadata()
            .is_ok_and(|after| identity(&after) == source.identity);
        if bytes.len() as u64 != info.len() || !unchanged {
            return Err(
                "A selected run file changed while reading. Prepare the run again.".to_owned(),
            );
        }
        let name = source
            .path
            .file_name()
            .map(|name| name.to_string_lossy().into_owned())
            .unwrap_or_else(|| "attachment".to_owned());
        let saved =
            crate::managed_upload::save_attachment(attachments_root, thread_id, &name, &bytes)
                .map_err(|_| "Unable to save the attachment.".to_owned())?;
        let mut segment = json!({ "kind": "attachment", "path": saved.to_string_lossy() });
        if let Some(mime) = mime_for_path(&saved) {
            segment["mimeType"] = json!(mime);
        }
        segments.push(segment);
    }
    Ok(segments)
}

/// The extension table of the shared prompt content (`MIME_BY_EXT`).
fn mime_for_path(path: &Path) -> Option<&'static str> {
    let extension = path.extension()?.to_str()?.to_ascii_lowercase();
    Some(match extension.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "svg" => "image/svg+xml",
        "bmp" => "image/bmp",
        "ico" => "image/x-icon",
        "avif" => "image/avif",
        "mp3" => "audio/mpeg",
        "wav" => "audio/wav",
        "m4a" => "audio/mp4",
        "ogg" | "oga" => "audio/ogg",
        "flac" => "audio/flac",
        "aac" => "audio/aac",
        "opus" => "audio/opus",
        "mp4" => "video/mp4",
        "webm" => "video/webm",
        "mov" => "video/quicktime",
        "ogv" => "video/ogg",
        "mkv" => "video/x-matroska",
        "pdf" => "application/pdf",
        "txt" => "text/plain",
        "json" => "application/json",
        "md" => "text/markdown",
        _ => return None,
    })
}

#[cfg(test)]
mod tests {
    #![allow(clippy::expect_used)]

    use super::*;

    #[test]
    fn a_file_is_attached_only_while_it_is_unchanged() {
        let dir = tempfile::TempDir::new().expect("dir");
        let file = dir.path().join("notes.md");
        std::fs::write(&file, "one").expect("write");
        let paths = json!([file.to_str().expect("utf8")]);
        let sources = inspect(Some(&paths)).expect("inspect");
        let store = dir.path().join("attachments");
        let segments = attach(&sources, &store, "thread", "go", &|| Ok(())).expect("attach");
        assert_eq!(segments[0], json!({ "kind": "text", "content": "go" }));
        assert_eq!(segments[1]["mimeType"], "text/markdown");
        let saved = segments[1]["path"].as_str().expect("path");
        assert_eq!(std::fs::read_to_string(saved).expect("saved"), "one");

        std::fs::write(&file, "changed").expect("write");
        let error = attach(&sources, &store, "thread", "go", &|| Ok(())).expect_err("changed");
        assert!(error.contains("changed after preparation"), "{error}");
        assert!(inspect(Some(&json!(["relative.md"]))).is_err());
        assert!(inspect(Some(&json!([dir.path().to_str()]))).is_err());
        assert!(inspect(Some(&json!([]))).is_err());
    }
}
