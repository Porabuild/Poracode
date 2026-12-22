//! Authenticated remote local-image reads over bounded managed-host IPC.

use base64::{Engine as _, engine::general_purpose::STANDARD};
use poracode_hostdb_writer::stdio::HostReply;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, Weak};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

const MAX_IMAGE_BYTES: u64 = 20 * 1024 * 1024;
const MAX_READ_CHUNK_BYTES: usize = 2 * 1024 * 1024;
const MAX_OPEN_IMAGES: usize = 16;
const OPEN_TTL: Duration = Duration::from_secs(30);
const REAPER_INTERVAL: Duration = Duration::from_secs(1);

const IMAGE_TYPES: [(&str, &str); 9] = [
    ("png", "image/png"),
    ("jpg", "image/jpeg"),
    ("jpeg", "image/jpeg"),
    ("gif", "image/gif"),
    ("webp", "image/webp"),
    ("svg", "image/svg+xml"),
    ("bmp", "image/bmp"),
    ("avif", "image/avif"),
    ("ico", "image/x-icon"),
];

pub struct LocalImages {
    state: Arc<Mutex<OpenImages>>,
    stop_reaper: Arc<AtomicBool>,
    reaper: Arc<Mutex<Option<JoinHandle<()>>>>,
}

#[derive(Default)]
struct OpenImages {
    files: HashMap<String, Arc<Mutex<OpenImage>>>,
}

struct OpenImage {
    file: File,
    canonical_path: PathBuf,
    size: u64,
    offset: u64,
    last_activity: Instant,
}

#[derive(Clone, Copy)]
struct ImageFailure {
    code: &'static str,
    status: u16,
    message: &'static str,
}

impl Default for LocalImages {
    fn default() -> Self {
        let state = Arc::new(Mutex::new(OpenImages::default()));
        let stop_reaper = Arc::new(AtomicBool::new(false));
        Self {
            state,
            stop_reaper,
            reaper: Arc::new(Mutex::new(None)),
        }
    }
}

impl Drop for LocalImages {
    fn drop(&mut self) {
        self.stop_reaper.store(true, Ordering::Release);
        let reaper = self.reaper.lock().ok().and_then(|mut reaper| reaper.take());
        if let Some(reaper) = reaper {
            reaper.thread().unpark();
            let _ = reaper.join();
        }
    }
}

impl LocalImages {
    pub fn dispatch(&mut self, op: &str, params: &Value) -> Result<HostReply, String> {
        match op {
            "host.localImage.open" => {
                let path = params
                    .get("path")
                    .and_then(Value::as_str)
                    .map(str::to_owned);
                let state = Arc::clone(&self.state);
                let weak_state = Arc::downgrade(&self.state);
                let reaper = Arc::clone(&self.reaper);
                let stop_reaper = Arc::clone(&self.stop_reaper);
                Ok(HostReply::Read(Box::new(move || {
                    let Some(path) = path.as_deref() else {
                        return Ok(failed(invalid_path()));
                    };
                    let (file, canonical_path, mime, size) = match open_image(path) {
                        Ok(opened) => opened,
                        Err(failure) => return Ok(failed(failure)),
                    };
                    let read_id = uuid::Uuid::new_v4().simple().to_string();
                    {
                        let mut state = state
                            .lock()
                            .map_err(|_| "local image store unavailable".to_owned())?;
                        expire_open_images(&mut state, Instant::now());
                        if state.files.len() >= MAX_OPEN_IMAGES {
                            return Ok(failed(capacity_failure()));
                        }
                        state.files.insert(
                            read_id.clone(),
                            Arc::new(Mutex::new(OpenImage {
                                file,
                                canonical_path,
                                size,
                                offset: 0,
                                last_activity: Instant::now(),
                            })),
                        );
                    }
                    if ensure_reaper(&reaper, weak_state, stop_reaper).is_err() {
                        if let Ok(mut state) = state.lock() {
                            state.files.remove(&read_id);
                        }
                        return Ok(failed(capacity_failure()));
                    }
                    Ok(json!({ "readId": read_id, "mime": mime, "size": size }))
                })))
            }
            "host.localImage.read" => {
                let read_id = params
                    .get("readId")
                    .and_then(Value::as_str)
                    .filter(|id| valid_read_id(id))
                    .map(str::to_owned)
                    .ok_or_else(|| "invalid local image read id".to_owned())?;
                let offset = params
                    .get("offset")
                    .and_then(Value::as_u64)
                    .ok_or_else(|| "invalid local image offset".to_owned())?;
                let state = Arc::clone(&self.state);
                Ok(HostReply::Read(Box::new(move || {
                    let image = {
                        let mut state = state
                            .lock()
                            .map_err(|_| "local image store unavailable".to_owned())?;
                        expire_open_images(&mut state, Instant::now());
                        let Some(image) = state.files.get(&read_id).cloned() else {
                            return Ok(failed(not_found()));
                        };
                        image
                    };
                    match read_image_chunk(&image, offset) {
                        Ok(value) => Ok(value),
                        Err(failure) => {
                            if let Ok(mut state) = state.lock() {
                                state.files.remove(&read_id);
                            }
                            Ok(failed(failure))
                        }
                    }
                })))
            }
            "host.localImage.close" => {
                let read_id = params
                    .get("readId")
                    .and_then(Value::as_str)
                    .filter(|id| valid_read_id(id))
                    .map(str::to_owned)
                    .ok_or_else(|| "invalid local image read id".to_owned())?;
                let state = Arc::clone(&self.state);
                Ok(HostReply::Read(Box::new(move || {
                    let mut state = state
                        .lock()
                        .map_err(|_| "local image store unavailable".to_owned())?;
                    state.files.remove(&read_id);
                    Ok(json!({ "closed": true }))
                })))
            }
            _ => Err(format!("unsupported local image operation: {op}")),
        }
    }
}

fn ensure_reaper(
    reaper: &Arc<Mutex<Option<JoinHandle<()>>>>,
    state: Weak<Mutex<OpenImages>>,
    stop: Arc<AtomicBool>,
) -> Result<(), ()> {
    let mut reaper = reaper.lock().map_err(|_| ())?;
    if reaper.is_none() {
        let worker_stop = Arc::clone(&stop);
        let worker_state = state.clone();
        let worker = thread::Builder::new()
            .name("local-image-expiry".into())
            .spawn(move || reap_expired(worker_state, worker_stop))
            .map_err(|_| ())?;
        *reaper = Some(worker);
    }
    Ok(())
}

fn reap_expired(state: Weak<Mutex<OpenImages>>, stop: Arc<AtomicBool>) {
    while !stop.load(Ordering::Acquire) {
        thread::park_timeout(REAPER_INTERVAL);
        if stop.load(Ordering::Acquire) {
            break;
        }
        let Some(state) = state.upgrade() else {
            break;
        };
        if let Ok(mut state) = state.lock() {
            expire_open_images(&mut state, Instant::now());
        }
    }
}

fn expire_open_images(state: &mut OpenImages, now: Instant) {
    state.files.retain(|_, image| {
        image
            .lock()
            .is_ok_and(|image| now.saturating_duration_since(image.last_activity) < OPEN_TTL)
    });
}

fn open_image(raw_path: &str) -> Result<(File, PathBuf, &'static str, u64), ImageFailure> {
    if raw_path.trim().is_empty() || raw_path.contains('\0') {
        return Err(invalid_path());
    }
    if cfg!(windows) && (raw_path.starts_with("\\\\") || raw_path.starts_with("//")) {
        return Err(invalid_path());
    }
    if cfg!(unix) && windows_drive_absolute(raw_path) {
        return Err(relative_path());
    }
    if !Path::new(raw_path).is_absolute() {
        return Err(relative_path());
    }
    let requested_mime = mime_for_path(Path::new(raw_path)).ok_or(ImageFailure {
        code: "unsupported_media_type",
        status: 415,
        message: "Only image files can be served.",
    })?;
    let requested_path = PathBuf::from(raw_path);
    let canonical_path = fs::canonicalize(&requested_path).map_err(|_| not_found())?;
    let canonical_mime = mime_for_path(&canonical_path).ok_or(ImageFailure {
        code: "unsupported_media_type",
        status: 415,
        message: "Only image files can be served.",
    })?;
    if canonical_mime != requested_mime {
        return Err(ImageFailure {
            code: "unsupported_media_type",
            status: 415,
            message: "Only image files can be served.",
        });
    }

    let file = open_regular_image(&canonical_path)?;
    let metadata = file.metadata().map_err(|_| not_found())?;
    if !metadata.is_file() {
        return Err(not_found());
    }
    if metadata.len() > MAX_IMAGE_BYTES {
        return Err(too_large());
    }
    let current_canonical = fs::canonicalize(&requested_path).map_err(|_| not_found())?;
    if current_canonical != canonical_path
        || mime_for_path(&current_canonical) != Some(requested_mime)
    {
        return Err(not_found());
    }
    verify_same_file(&file, &canonical_path)?;
    Ok((file, canonical_path, requested_mime, metadata.len()))
}

fn open_regular_image(path: &Path) -> Result<File, ImageFailure> {
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK | libc::O_CLOEXEC);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.custom_flags(0x0020_0000); // FILE_FLAG_OPEN_REPARSE_POINT
    }
    let file = options.open(path).map_err(|_| not_found())?;
    let metadata = file.metadata().map_err(|_| not_found())?;
    if !metadata.is_file() {
        return Err(not_found());
    }
    verify_same_file(&file, path)?;
    Ok(file)
}

fn verify_same_file(file: &File, path: &Path) -> Result<(), ImageFailure> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let opened = file.metadata().map_err(|_| not_found())?;
        let current = fs::metadata(path).map_err(|_| not_found())?;
        if !current.is_file() || opened.dev() != current.dev() || opened.ino() != current.ino() {
            return Err(not_found());
        }
    }
    #[cfg(windows)]
    {
        let opened = crate::windows_file::from_file(file).map_err(|_| not_found())?;
        let current = crate::windows_file::at_path(path).map_err(|_| not_found())?;
        if opened != current {
            return Err(not_found());
        }
    }
    Ok(())
}

fn read_image_chunk(image: &Arc<Mutex<OpenImage>>, offset: u64) -> Result<Value, ImageFailure> {
    let mut image = image.lock().map_err(|_| not_found())?;
    image.last_activity = Instant::now();
    if offset != image.offset {
        return Err(not_found());
    }
    let metadata = image.file.metadata().map_err(|_| not_found())?;
    if !metadata.is_file() {
        return Err(not_found());
    }
    if metadata.len() > MAX_IMAGE_BYTES {
        return Err(too_large());
    }
    if metadata.len() != image.size {
        return Err(not_found());
    }
    verify_same_file(&image.file, &image.canonical_path)?;
    let chunk_len = image
        .size
        .saturating_sub(offset)
        .min(MAX_READ_CHUNK_BYTES as u64) as usize;
    let mut bytes = vec![0u8; chunk_len];
    if chunk_len > 0 {
        image
            .file
            .seek(SeekFrom::Start(offset))
            .map_err(|_| not_found())?;
        if image.file.read_exact(&mut bytes).is_err() {
            return Err(not_found());
        }
    }
    image.offset += chunk_len as u64;
    image.last_activity = Instant::now();
    Ok(json!({
        "dataBase64": STANDARD.encode(bytes),
        "totalBytes": image.size,
    }))
}

fn valid_read_id(id: &str) -> bool {
    id.len() == 32
        && id
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

fn windows_drive_absolute(path: &str) -> bool {
    let bytes = path.as_bytes();
    bytes.len() >= 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && matches!(bytes[2], b'/' | b'\\')
}

pub(crate) fn mime_for_path(path: &Path) -> Option<&'static str> {
    let extension = path.extension()?.to_str()?.to_ascii_lowercase();
    IMAGE_TYPES
        .iter()
        .find_map(|(candidate, mime)| (*candidate == extension).then_some(*mime))
}

fn invalid_path() -> ImageFailure {
    ImageFailure {
        code: "invalid_path",
        status: 400,
        message: "An absolute image path is required.",
    }
}

fn relative_path() -> ImageFailure {
    ImageFailure {
        code: "invalid_path",
        status: 400,
        message: "The image path must be absolute.",
    }
}

fn not_found() -> ImageFailure {
    ImageFailure {
        code: "image_not_found",
        status: 404,
        message: "The image file does not exist or is no longer available.",
    }
}

fn too_large() -> ImageFailure {
    ImageFailure {
        code: "image_too_large",
        status: 413,
        message: "The image file is too large.",
    }
}

fn capacity_failure() -> ImageFailure {
    ImageFailure {
        code: "image_not_found",
        status: 404,
        message: "The image file is not available.",
    }
}

fn failed(failure: ImageFailure) -> Value {
    json!({
        "error": {
            "code": failure.code,
            "status": failure.status,
            "message": failure.message,
        }
    })
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used, clippy::panic)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    fn call(store: &mut LocalImages, op: &str, params: Value) -> Result<Value, String> {
        match store.dispatch(op, &params)? {
            HostReply::Ready(value) => Ok(value),
            HostReply::Read(job) | HostReply::Join(job) => job(),
        }
    }

    #[test]
    fn opens_and_reads_image_through_bounded_chunks() -> Result<(), String> {
        let temp = tempdir().map_err(|error| error.to_string())?;
        let path = temp.path().join("preview.PNG");
        let contents = vec![0x37; MAX_READ_CHUNK_BYTES + 23];
        fs::write(&path, &contents).map_err(|error| error.to_string())?;
        let mut store = LocalImages::default();
        let opened = call(
            &mut store,
            "host.localImage.open",
            json!({ "path": path.to_string_lossy() }),
        )?;
        assert_eq!(opened["mime"], "image/png");
        assert_eq!(opened["size"], contents.len() as u64);
        let read_id = opened["readId"]
            .as_str()
            .ok_or("missing read id")?
            .to_owned();

        let mut restored = Vec::new();
        let mut offset = 0u64;
        while offset < contents.len() as u64 {
            let chunk = call(
                &mut store,
                "host.localImage.read",
                json!({ "readId": read_id, "offset": offset }),
            )?;
            assert_eq!(chunk["totalBytes"], contents.len() as u64);
            let data = STANDARD
                .decode(chunk["dataBase64"].as_str().ok_or("missing data")?)
                .map_err(|error| error.to_string())?;
            assert!(!data.is_empty());
            offset += data.len() as u64;
            restored.extend_from_slice(&data);
        }
        assert_eq!(restored, contents);
        assert_eq!(
            call(
                &mut store,
                "host.localImage.close",
                json!({ "readId": read_id }),
            )?["closed"],
            true
        );
        assert_eq!(
            call(
                &mut store,
                "host.localImage.close",
                json!({ "readId": read_id }),
            )?["closed"],
            true
        );
        Ok(())
    }

    #[test]
    fn maps_invalid_missing_unsupported_and_non_file_paths() -> Result<(), String> {
        let temp = tempdir().map_err(|error| error.to_string())?;
        let directory_image = temp.path().join("folder.png");
        fs::create_dir(&directory_image).map_err(|error| error.to_string())?;
        let missing = temp.path().join("missing.png");
        let text = temp.path().join("note.txt");
        fs::write(&text, b"text").map_err(|error| error.to_string())?;
        let mut store = LocalImages::default();
        for (path, code, status) in [
            ("relative.png".to_owned(), "invalid_path", 400),
            (
                missing.to_string_lossy().into_owned(),
                "image_not_found",
                404,
            ),
            (
                text.to_string_lossy().into_owned(),
                "unsupported_media_type",
                415,
            ),
            (
                directory_image.to_string_lossy().into_owned(),
                "image_not_found",
                404,
            ),
        ] {
            let response = call(&mut store, "host.localImage.open", json!({ "path": path }))?;
            assert_eq!(response["error"]["code"], code);
            assert_eq!(response["error"]["status"], status);
        }
        let response = call(
            &mut store,
            "host.localImage.open",
            json!({ "path": "\0.png" }),
        )?;
        assert_eq!(response["error"]["code"], "invalid_path");
        Ok(())
    }

    #[test]
    fn catches_growth_past_cap_on_the_open_descriptor() -> Result<(), String> {
        let temp = tempdir().map_err(|error| error.to_string())?;
        let path = temp.path().join("large.png");
        fs::write(&path, b"x").map_err(|error| error.to_string())?;
        let mut store = LocalImages::default();
        let opened = call(
            &mut store,
            "host.localImage.open",
            json!({ "path": path.to_string_lossy() }),
        )?;
        let read_id = opened["readId"].as_str().ok_or("missing read id")?;
        let file = OpenOptions::new()
            .write(true)
            .open(&path)
            .map_err(|error| error.to_string())?;
        file.set_len(MAX_IMAGE_BYTES + 1)
            .map_err(|error| error.to_string())?;
        let response = call(
            &mut store,
            "host.localImage.read",
            json!({ "readId": read_id, "offset": 0 }),
        )?;
        assert_eq!(response["error"]["code"], "image_too_large");
        assert_eq!(response["error"]["status"], 413);
        Ok(())
    }

    #[cfg(unix)]
    #[test]
    fn canonical_extension_is_checked_and_open_descriptor_survives_link_replacement()
    -> Result<(), String> {
        use std::os::unix::fs::symlink;

        let temp = tempdir().map_err(|error| error.to_string())?;
        let first = temp.path().join("first.png");
        let second = temp.path().join("second.png");
        let alias = temp.path().join("alias.png");
        fs::write(&first, b"first image").map_err(|error| error.to_string())?;
        fs::write(&second, b"other image").map_err(|error| error.to_string())?;
        symlink(&first, &alias).map_err(|error| error.to_string())?;
        let mut store = LocalImages::default();
        let opened = call(
            &mut store,
            "host.localImage.open",
            json!({ "path": alias.to_string_lossy() }),
        )?;
        let read_id = opened["readId"]
            .as_str()
            .ok_or("missing read id")?
            .to_owned();

        fs::remove_file(&alias).map_err(|error| error.to_string())?;
        symlink(&second, &alias).map_err(|error| error.to_string())?;
        let response = call(
            &mut store,
            "host.localImage.read",
            json!({ "readId": read_id, "offset": 0 }),
        )?;
        let bytes = STANDARD
            .decode(response["dataBase64"].as_str().ok_or("missing data")?)
            .map_err(|error| error.to_string())?;
        assert_eq!(bytes, b"first image");

        let text = temp.path().join("secret.txt");
        fs::write(&text, b"not an image").map_err(|error| error.to_string())?;
        fs::remove_file(&alias).map_err(|error| error.to_string())?;
        symlink(&text, &alias).map_err(|error| error.to_string())?;
        let rejected = call(
            &mut store,
            "host.localImage.open",
            json!({ "path": alias.to_string_lossy() }),
        )?;
        assert_eq!(rejected["error"]["code"], "unsupported_media_type");
        Ok(())
    }

    #[test]
    fn expires_idle_handles_after_the_bounded_lifetime() {
        let mut state = OpenImages::default();
        state.files.insert(
            "id".to_owned(),
            Arc::new(Mutex::new(OpenImage {
                file: File::open(std::env::current_exe().expect("test executable")).expect("file"),
                canonical_path: PathBuf::new(),
                size: 1,
                offset: 0,
                last_activity: Instant::now() - OPEN_TTL - Duration::from_secs(1),
            })),
        );
        expire_open_images(&mut state, Instant::now());
        assert!(state.files.is_empty());
    }
}
