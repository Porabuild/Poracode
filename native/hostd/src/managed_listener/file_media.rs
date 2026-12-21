//! Native playback for a file that was authorized by the managed HTTP route.
//!
//! The path and metadata arrive over the authenticated private listener pipe.
//! We reopen the file without following a final symlink, re-check its identity
//! and project containment, and keep both the file and channel alive for the
//! duration of the back-pressured response body.
use super::http1::Body;
use futures_util::stream;
use http_body_util::{BodyExt, Empty, StreamBody};
use hyper::{
    Response, StatusCode,
    body::{Bytes, Frame},
    header::{CONTENT_LENGTH, CONTENT_TYPE, HeaderName, HeaderValue, TRANSFER_ENCODING, UPGRADE},
};
use serde::Deserialize;
use std::{
    io::{self, Read, Seek, SeekFrom},
    path::{Path, PathBuf},
    time::UNIX_EPOCH,
};
use tokio::io::{AsyncRead, AsyncReadExt};

#[cfg(test)]
mod tests;

const CHUNK_SIZE: usize = 64 * 1024;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct FilePlayback {
    pub(super) path: String,
    #[serde(default)]
    pub(super) project_root: Option<String>,
    pub(super) dev: String,
    pub(super) ino: String,
    pub(super) size: u64,
    pub(super) mtime_ns: String,
    #[serde(default)]
    pub(super) start: Option<u64>,
    #[serde(default)]
    pub(super) end: Option<u64>,
}

fn bad() -> io::Error {
    io::Error::new(
        io::ErrorKind::InvalidData,
        "Invalid native file playback response",
    )
}

fn empty_body() -> Body {
    Empty::new().map_err(|never| match never {}).boxed_unsync()
}

fn error_response(status: StatusCode, code: &'static str, message: &'static str) -> Response<Body> {
    let bytes = serde_json::to_vec(&serde_json::json!({"error":{"code":code,"message":message}}))
        .unwrap_or_else(|_| b"{\"error\":{\"code\":\"media_unavailable\",\"message\":\"The media file is unavailable.\"}}".to_vec());
    let mut response = Response::new(
        http_body_util::Full::new(Bytes::from(bytes))
            .map_err(|never| match never {})
            .boxed_unsync(),
    );
    *response.status_mut() = status;
    response.headers_mut().insert(
        CONTENT_TYPE,
        HeaderValue::from_static("application/json; charset=utf-8"),
    );
    response
}

fn unavailable() -> Response<Body> {
    error_response(
        StatusCode::NOT_FOUND,
        "media_not_found",
        "The media file is unavailable.",
    )
}

fn changed() -> Response<Body> {
    error_response(
        StatusCode::CONFLICT,
        "media_file_changed",
        "The media file changed; reopen its preview.",
    )
}

#[cfg(unix)]
fn open_regular(path: &Path) -> io::Result<std::fs::File> {
    use std::os::unix::fs::OpenOptionsExt;
    std::fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)
}

#[cfg(windows)]
fn open_regular(path: &Path) -> io::Result<std::fs::File> {
    use std::os::windows::fs::OpenOptionsExt;
    const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
    std::fs::OpenOptions::new()
        .read(true)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)
}

#[cfg(not(any(unix, windows)))]
fn open_regular(path: &Path) -> io::Result<std::fs::File> {
    std::fs::File::open(path)
}

#[cfg(unix)]
pub(crate) fn identity(
    file: &std::fs::File,
    metadata: &std::fs::Metadata,
) -> io::Result<(u64, u64)> {
    use std::os::unix::fs::MetadataExt;
    let _ = file;
    Ok((metadata.dev(), metadata.ino()))
}

#[cfg(windows)]
pub(crate) fn identity(
    file: &std::fs::File,
    _metadata: &std::fs::Metadata,
) -> io::Result<(u64, u64)> {
    use std::os::windows::io::AsRawHandle;
    use windows::Win32::{
        Foundation::HANDLE,
        Storage::FileSystem::{BY_HANDLE_FILE_INFORMATION, GetFileInformationByHandle},
    };

    let mut info = BY_HANDLE_FILE_INFORMATION::default();
    // SAFETY: the borrowed File keeps its handle live and info is writable.
    unsafe { GetFileInformationByHandle(HANDLE(file.as_raw_handle()), &mut info) }
        .map_err(io::Error::other)?;
    let file_index = (u64::from(info.nFileIndexHigh) << 32) | u64::from(info.nFileIndexLow);
    Ok((u64::from(info.dwVolumeSerialNumber), file_index))
}

#[cfg(not(any(unix, windows)))]
pub(crate) fn identity(_: &std::fs::File, _: &std::fs::Metadata) -> io::Result<(u64, u64)> {
    Ok((0, 0))
}

fn modified_ns(metadata: &std::fs::Metadata) -> io::Result<String> {
    let modified = metadata.modified()?;
    let duration = modified.duration_since(UNIX_EPOCH).map_err(|_| bad())?;
    Ok(duration.as_nanos().to_string())
}

fn canonical_path(value: &str) -> io::Result<PathBuf> {
    let path = Path::new(value);
    if !path.is_absolute() || value.contains('\0') {
        return Err(bad());
    }
    let canonical = std::fs::canonicalize(path)?;
    #[cfg(windows)]
    if !value.starts_with(r"\\?\") {
        let text = canonical.to_str().ok_or_else(bad)?;
        if let Some(unc) = text.strip_prefix(r"\\?\UNC\") {
            return Ok(PathBuf::from(format!(r"\\{unc}")));
        }
        if let Some(local) = text.strip_prefix(r"\\?\") {
            return Ok(PathBuf::from(local));
        }
    }
    Ok(canonical)
}

fn validate(playback: &FilePlayback, file: &std::fs::File) -> io::Result<()> {
    let path = canonical_path(&playback.path)?;
    if path.as_os_str() != Path::new(&playback.path).as_os_str() {
        return Err(bad());
    }
    if let Some(root) = playback.project_root.as_deref() {
        let canonical_root = canonical_path(root)?;
        if canonical_root.as_os_str() != Path::new(root).as_os_str()
            || !path.starts_with(&canonical_root)
            || path == canonical_root
        {
            return Err(bad());
        }
    }
    let metadata = file.metadata()?;
    if !metadata.is_file() {
        return Err(bad());
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if metadata.file_attributes() & 0x400 != 0 {
            return Err(bad());
        }
    }
    let (dev, ino) = identity(file, &metadata)?;
    if dev.to_string() != playback.dev
        || ino.to_string() != playback.ino
        || metadata.len() != playback.size
        || modified_ns(&metadata)? != playback.mtime_ns
    {
        return Err(io::Error::new(
            io::ErrorKind::AlreadyExists,
            "file identity changed",
        ));
    }
    Ok(())
}

fn response_headers(
    status: u16,
    raw_headers: Vec<String>,
    expected_length: u64,
) -> io::Result<Response<Body>> {
    if !(200..600).contains(&status) || !raw_headers.len().is_multiple_of(2) {
        return Err(bad());
    }
    let mut response = Response::new(empty_body());
    *response.status_mut() = StatusCode::from_u16(status).map_err(|_| bad())?;
    let mut content_length = None;
    for pair in raw_headers.as_chunks::<2>().0 {
        let name = HeaderName::from_bytes(pair[0].as_bytes()).map_err(|_| bad())?;
        if name == TRANSFER_ENCODING || name == UPGRADE {
            continue;
        }
        let value = pair[1]
            .chars()
            .map(|c| u8::try_from(c).map_err(|_| bad()))
            .collect::<Result<Vec<_>, _>>()?;
        if name == CONTENT_LENGTH {
            let parsed = std::str::from_utf8(&value)
                .ok()
                .and_then(|s| s.parse::<u64>().ok())
                .ok_or_else(bad)?;
            if content_length
                .replace(parsed)
                .is_some_and(|old| old != parsed)
            {
                return Err(bad());
            }
        }
        response
            .headers_mut()
            .append(name, HeaderValue::from_bytes(&value).map_err(|_| bad())?);
    }
    if let Some(length) = content_length {
        if length != expected_length {
            return Err(bad());
        }
    } else {
        response
            .headers_mut()
            .insert(CONTENT_LENGTH, HeaderValue::from(expected_length));
    }
    Ok(response)
}

/// Reopens and verifies an authorized file, then streams only the admitted
/// inclusive interval. The private reader is held as a cancellation witness:
/// TS destroys that channel on grant revocation, which stops the body stream.
pub(super) async fn http_response<R>(
    playback: FilePlayback,
    status: u16,
    raw_headers: Vec<String>,
    lifetime: R,
    permit: tokio::sync::OwnedSemaphorePermit,
) -> io::Result<Response<Body>>
where
    R: AsyncRead + Unpin + Send + 'static,
{
    let file = match open_regular(Path::new(&playback.path)) {
        Ok(file) => file,
        Err(_) => return Ok(unavailable()),
    };
    if let Err(error) = validate(&playback, &file) {
        return Ok(if error.kind() == io::ErrorKind::AlreadyExists {
            changed()
        } else {
            unavailable()
        });
    }
    let (offset, length) = match (playback.start, playback.end, status) {
        (None, None, 200) => (0, playback.size),
        (Some(start), Some(end), 206) if start <= end && end < playback.size => {
            (start, end - start + 1)
        }
        (None, None, 416) => (0, 0),
        _ => return Err(bad()),
    };
    let mut response = response_headers(status, raw_headers, length)?;
    if length == 0 {
        drop((file, lifetime, permit));
        return Ok(response);
    }
    let mut file = file;
    file.seek(SeekFrom::Start(offset))?;
    let frames = stream::try_unfold(
        (file, 0u64, lifetime, permit),
        move |(mut file, sent, mut lifetime, permit)| async move {
            if sent >= length {
                return Ok::<_, io::Error>(None);
            }
            let count = (length - sent).min(CHUNK_SIZE as u64) as usize;
            let read = tokio::task::spawn_blocking(move || {
                let mut bytes = vec![0; count];
                let mut total = 0;
                while total < count {
                    let n = file.read(&mut bytes[total..])?;
                    if n == 0 {
                        return Err(io::Error::new(
                            io::ErrorKind::UnexpectedEof,
                            "file changed during playback",
                        ));
                    }
                    total += n;
                }
                Ok::<_, io::Error>((file, bytes))
            });
            tokio::pin!(read);
            let mut cancelled = [0u8; 1];
            tokio::select! {
                biased;
                result = lifetime.read(&mut cancelled) => {
                    let _ = result;
                    Err(io::Error::new(io::ErrorKind::Interrupted, "file playback cancelled"))
                }
                result = &mut read => {
                    let (file, bytes) = result.map_err(io::Error::other)??;
                    let sent = sent + bytes.len() as u64;
                    Ok(Some((Frame::data(Bytes::from(bytes)), (file, sent, lifetime, permit))))
                }
            }
        },
    );
    *response.body_mut() = StreamBody::new(frames).boxed_unsync();
    Ok(response)
}
