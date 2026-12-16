//! Private, paginated skill-root reads requested by the live supervisor.
use super::scanner_file::{is_reparse_point, open_regular_file};
use poracode_supervisor::skills_scanner::scan_skill_root_page;
use serde_json::{Value, json};
use std::{
    fs,
    io::Read,
    path::{Component, Path, PathBuf},
};

const MAX_ROOT_PATH_UNITS: usize = 32 * 1024;
const MAX_SKILL_BYTES: usize = 1024 * 1024;

pub(super) fn scan_root_page(params: &Value) -> Result<Value, String> {
    let root = parse_root(params)?;
    let offset = params["offset"]
        .as_u64()
        .filter(|offset| *offset <= 1_000_000)
        .ok_or("invalid skill root offset")?;
    let offset = usize::try_from(offset).map_err(|_| "invalid skill root offset")?;
    let page = scan_skill_root_page(&root, offset, 64).map_err(|error| error.to_string())?;
    if page.next_offset.is_some_and(|next| next > 1_000_000) {
        return Err("skill root has too many entries".into());
    }
    serde_json::to_value(page).map_err(|error| error.to_string())
}

pub(super) fn read_skill_file(params: &Value) -> Result<Value, String> {
    let root = parse_root(params)?;
    let name = params["folderName"]
        .as_str()
        .filter(|name| {
            !name.is_empty() && !name.contains('\0') && name.encode_utf16().count() <= 255
        })
        .ok_or("invalid skill folder name")?;
    let mut components = Path::new(name).components();
    if !matches!(components.next(), Some(Component::Normal(_))) || components.next().is_some() {
        return Err("invalid skill folder name".into());
    }
    let folder = root.join(name);
    let metadata = fs::symlink_metadata(&folder).map_err(|error| error.to_string())?;
    if is_reparse_point(&metadata) || !metadata.is_dir() {
        return Err("skill folder changed during scan".into());
    }
    let path = folder.join("SKILL.md");
    let mut file = match open_regular_file(&path) {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Ok(json!({"state":"missing"}));
        }
        Err(_) => return Ok(json!({"state":"read-error"})),
    };
    let mut bytes = Vec::new();
    if file
        .by_ref()
        .take(1_048_577)
        .read_to_end(&mut bytes)
        .is_err()
    {
        return Ok(json!({"state":"read-error"}));
    }
    if bytes.len() > MAX_SKILL_BYTES {
        return Ok(json!({"state":"too-large"}));
    }
    Ok(json!({
        "state":"ok",
        "content":String::from_utf8_lossy(&bytes),
    }))
}

fn parse_root(params: &Value) -> Result<PathBuf, String> {
    let value = params["root"]
        .as_str()
        .filter(|root| {
            !root.is_empty()
                && !root.contains('\0')
                && root.encode_utf16().count() <= MAX_ROOT_PATH_UNITS
        })
        .ok_or("invalid skill root")?;
    let root = PathBuf::from(value);
    if !root.is_absolute() {
        return Err("invalid skill root".into());
    }
    Ok(root)
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;

    #[test]
    fn reads_only_direct_non_linked_skill_folders() {
        let temp = tempfile::tempdir().expect("temporary root");
        let folder = temp.path().join("review");
        fs::create_dir(&folder).expect("skill folder");
        fs::write(folder.join("SKILL.md"), "---\nname: review\n---\n").expect("skill file");
        let reply = read_skill_file(&json!({
            "root": temp.path().to_string_lossy(),
            "folderName": "review"
        }))
        .expect("native file read");
        assert_eq!(reply["state"], "ok");
        assert_eq!(reply["content"], "---\nname: review\n---\n");
        assert!(
            read_skill_file(&json!({
                "root": temp.path().to_string_lossy(),
                "folderName": "../outside"
            }))
            .is_err()
        );
    }

    #[cfg(unix)]
    #[test]
    fn refuses_symlinked_skill_file() {
        use std::os::unix::fs::symlink;

        let temp = tempfile::tempdir().expect("temporary root");
        let folder = temp.path().join("review");
        fs::create_dir(&folder).expect("skill folder");
        let target = temp.path().join("outside");
        fs::write(&target, "---\nname: outside\n---\n").expect("target file");
        symlink(target, folder.join("SKILL.md")).expect("skill file link");

        let reply = read_skill_file(&json!({
            "root": temp.path().to_string_lossy(),
            "folderName": "review"
        }))
        .expect("native response");
        assert_eq!(reply["state"], "read-error");
    }

    #[cfg(windows)]
    #[test]
    fn refuses_reparse_skill_file_when_symlink_creation_is_available() {
        use std::os::windows::fs::symlink_file;

        let temp = tempfile::tempdir().expect("temporary root");
        let folder = temp.path().join("review");
        fs::create_dir(&folder).expect("skill folder");
        let target = temp.path().join("outside");
        fs::write(&target, "---\nname: outside\n---\n").expect("target file");
        if symlink_file(&target, folder.join("SKILL.md")).is_err() {
            return;
        }
        let reply = read_skill_file(&json!({
            "root": temp.path().to_string_lossy(),
            "folderName": "review"
        }))
        .expect("native response");
        assert_eq!(reply["state"], "read-error");
    }

    #[cfg(unix)]
    #[test]
    fn rejects_fifo_without_waiting_for_a_writer() {
        use std::{ffi::CString, os::unix::ffi::OsStrExt, sync::mpsc, thread, time::Duration};

        let temp = tempfile::tempdir().expect("temporary root");
        let folder = temp.path().join("review");
        fs::create_dir(&folder).expect("skill folder");
        let fifo = folder.join("SKILL.md");
        let fifo_path = CString::new(fifo.as_os_str().as_bytes()).expect("fifo path");
        // SAFETY: fifo_path is NUL-terminated and points to a writable test path.
        assert_eq!(unsafe { libc::mkfifo(fifo_path.as_ptr(), 0o600) }, 0);

        let (sender, receiver) = mpsc::channel();
        let root = temp.path().to_string_lossy().into_owned();
        let reader = thread::spawn(move || {
            let result = read_skill_file(&json!({"root":root,"folderName":"review"}));
            let _ = sender.send(result);
        });
        let result = match receiver.recv_timeout(Duration::from_secs(2)) {
            Ok(result) => result,
            Err(mpsc::RecvTimeoutError::Timeout) => {
                // Unblock a regressed blocking open before failing the test.
                let writer = fs::OpenOptions::new()
                    .write(true)
                    .open(&fifo)
                    .expect("fifo writer");
                drop(writer);
                let _ = receiver.recv_timeout(Duration::from_secs(2));
                reader.join().expect("reader thread");
                panic!("native skill read blocked while opening a FIFO");
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => panic!("reader thread disconnected"),
        };
        reader.join().expect("reader thread");
        assert_eq!(result.expect("native response")["state"], "read-error");
    }

    #[test]
    fn bounds_skill_file_content_and_rejects_malformed_roots() {
        let temp = tempfile::tempdir().expect("temporary root");
        let folder = temp.path().join("large");
        fs::create_dir(&folder).expect("skill folder");
        fs::write(folder.join("SKILL.md"), vec![b'x'; MAX_SKILL_BYTES + 1])
            .expect("oversized skill");
        let reply = read_skill_file(&json!({
            "root": temp.path().to_string_lossy(),
            "folderName": "large"
        }))
        .expect("native response");
        assert_eq!(reply["state"], "too-large");
        assert!(read_skill_file(&json!({"root":"relative","folderName":"large"})).is_err());
        assert!(read_skill_file(&json!({"root":"\0","folderName":"large"})).is_err());
        let oversized_root = format!(
            "{}{}",
            temp.path().display(),
            "x".repeat(MAX_ROOT_PATH_UNITS)
        );
        assert!(parse_root(&json!({"root":oversized_root})).is_err());
        assert!(
            scan_root_page(&json!({
                "root": temp.path().to_string_lossy(),
                "offset": -1
            }))
            .is_err()
        );
    }
}
